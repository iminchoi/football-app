"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Users,
  Sparkles,
  ShoppingBag,
  ArrowLeft,
  ArrowRight,
  Star,
  AlertTriangle,
  Lock,
  LogIn,
  CheckCircle2,
  Minus,
  Plus,
  BarChart3,
  ListOrdered,
  TrendingUp,
} from "lucide-react";
import {
  ActiveMatchContext,
  Match,
  MatchStatus,
  Player,
  Holding,
  TradeType,
  buildActiveMatchContext,
  getPositionLine,
} from "@/types";
import {
  useTradeStore,
  roundToTen,
  doesPlayerBelongToMatch,
  doesPlayerBelongToTeam,
  isNationalTeamMatch,
  calculateChangePercentFromOpen,
} from "@/store/useTradeStore";
import { formatMinuteLabel, type PlayerEvent } from "@/lib/priceEngine";
import {
  findLineupEntryForPlayer,
  findStorePlayerIndex,
  reconcileTeamGoalMarkers,
  resolveMatchManagers,
  resolvePlayerMatchStatus,
  type PlayerMatchLineupStatus,
} from "@/lib/lineupStatus";
import {
  formatPlayerDisplayName,
  resolvePlayerDisplayName,
} from "@/lib/playerDisplayName";
import {
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveSyncedMatch,
  resolveSyncedMatchFromContext,
} from "@/lib/matchSync";
import {
  buildFormationRows,
  buildTeamLineupForMatch,
  resolvePitchFormationLabel,
} from "@/lib/lineupBuilder";
import { resolvePlayerQuote } from "@/lib/playerQuote";
import { getCircuitBreakerRemainingSec } from "@/lib/orderGate";
import { WEIGHTS } from "@/lib/weights";
import { getTierConfig } from "@/utils/tier";
import {
  getPositionCode,
  getPositionFullLabel,
  getPositionLineBadgeClass,
  getPriceHeatmapStyles,
} from "@/lib/positionLabel";
import {
  getTeamBadgeStyle,
  isLightTeamColor,
  resolveMatchTeamColors,
} from "@/lib/teamColors";
import PlayerAvatar from "@/components/PlayerAvatar";
import {
  LazyMatchTimelineChart,
  LazyFullScreenCandleChartModal,
  LazyPlayerDetailModal,
} from "@/components/market/LazyCharts";

interface MatchCardBadgesProps {
  yellowCards: number;
  redCards: number;
  size?: "xs" | "sm";
}

function MatchCardBadges({
  yellowCards,
  redCards,
  size = "xs",
}: MatchCardBadgesProps) {
  if (yellowCards <= 0 && redCards <= 0) return null;
  const cardDim =
    size === "xs"
      ? "h-[11px] w-[7.5px] rounded-[1.5px]"
      : "h-[12px] w-[8.5px] rounded-[2px]";
  const yellowCount = Math.min(2, yellowCards);
  const redCount = Math.min(1, redCards);

  return (
    <span
      data-testid="match-card-badges"
      className="inline-flex shrink-0 items-center gap-0.5"
      aria-label={[
        yellowCount > 0 ? `옐로카드 ${yellowCount}장` : "",
        redCount > 0 ? `레드카드 ${redCount}장` : "",
      ]
        .filter(Boolean)
        .join(", ")}
    >
      {Array.from({ length: yellowCount }).map((_, idx) => (
        <span
          key={`yc-${idx}`}
          data-testid="yellow-card-badge"
          title="옐로카드"
          className={`inline-block ${cardDim} border border-amber-500/70 bg-[#FACC15] shadow-sm`}
        />
      ))}
      {Array.from({ length: redCount }).map((_, idx) => (
        <span
          key={`rc-${idx}`}
          data-testid="red-card-badge"
          title="레드카드"
          className={`inline-block ${cardDim} border border-rose-700/70 bg-[#EF4444] shadow-sm`}
        />
      ))}
    </span>
  );
}

interface SubTimeBadgeProps {
  direction: "IN" | "OUT";
  minute: number;
  compact?: boolean;
}

function SubTimeBadge({
  direction,
  minute,
  compact = false,
}: SubTimeBadgeProps) {
  const isIn = direction === "IN";
  const label = formatMinuteLabel(minute);

  return (
    <span
      data-testid={isIn ? "sub-in-badge" : "sub-out-badge"}
      title={isIn ? `${label} 교체 투입` : `${label} 교체 아웃`}
      className={`inline-flex shrink-0 items-center gap-0.5 rounded-md border font-mono font-extrabold tabular-nums leading-none whitespace-nowrap ${
        compact ? "px-1 py-0.5 text-[10px]" : "px-1.5 py-0.5 text-[11px]"
      } ${
        isIn
          ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
          : "border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]"
      }`}
    >
      <span>{label}</span>
      {isIn ? (
        <ArrowRight className="h-2.5 w-2.5 text-[#007A4D]" strokeWidth={2.75} />
      ) : (
        <ArrowLeft className="h-2.5 w-2.5 text-[#BE123C]" strokeWidth={2.75} />
      )}
    </span>
  );
}

/**
 * Quote source for a player whose stored price follows another fixture than the
 * one shown (club and national team): the stored player and that fixture's status.
 */
interface OtherFixturePriceSource {
  player: Player;
  status: MatchStatus;
}

interface PitchPlayerNodeProps {
  player: Player;
  teamColor: string;
  holdingQty: number;
  status: PlayerMatchLineupStatus;
  matchStatus: MatchStatus;
  priceSource?: OtherFixturePriceSource;
  isSelected?: boolean;
  isDenseFiveCol?: boolean;
  onSelect: (player: Player) => void;
}

/**
 * Two-tone pitch player card. All prices come from `resolvePlayerQuote` (SSOT).
 * - Top status bar: change % + match rating while LIVE/FT. Before kickoff (PRE)
 *   there is no change or match rating yet, so the bar turns neutral and labels
 *   the price as the base price, leaving the price as the primary figure.
 * - < sm (375px phones, 4~5 cards per row): three compact rows — status bar
 *   with jersey #, full-width name, price + event icons — so the whole XI
 *   fits one screen and names keep the full card width.
 *   The position label is omitted there because the card's place on the pitch
 *   already shows it; the tooltip and order sheet still name it.
 * - >= sm: dedicated meta row (jersey #, captain, holdings | events), name,
 *   Korean position label, and price.
 */
const PitchPlayerNode = React.memo(function PitchPlayerNode({
  player,
  teamColor,
  holdingQty,
  status,
  matchStatus,
  priceSource,
  isSelected = false,
  isDenseFiveCol = false,
  onSelect,
}: PitchPlayerNodeProps) {
  const quote = priceSource
    ? resolvePlayerQuote(priceSource.player, priceSource.status)
    : resolvePlayerQuote(player, matchStatus);
  const isPreMatch = quote.isPreMatch;
  const displayPrice = quote.currentPrice;
  const pctNum = quote.changePct;
  const isUp = quote.diff > 0;
  const isDown = quote.diff < 0;
  const displayName = resolvePlayerDisplayName(player);
  const positionCode = getPositionCode(player.position);
  const heat = getPriceHeatmapStyles(pctNum);
  const tier = isPreMatch ? getTierConfig(quote.basePrice).tier : null;

  const hasEventBadges =
    status.goals > 0 ||
    status.assists > 0 ||
    status.yellowCards > 0 ||
    status.redCards > 0 ||
    status.subOutMinute !== undefined;

  const renderEventBadges = (compact: boolean) => (
    <>
      {status.goals > 0 && (
        <span
          title={`득점 ${status.goals}`}
          className="text-[10px] sm:text-[11px] font-black leading-none text-[#0F172A]"
        >
          ⚽{status.goals > 1 ? status.goals : ""}
        </span>
      )}
      {status.assists > 0 && (
        <span
          title={`도움 ${status.assists}`}
          className="text-[10px] sm:text-[11px] font-black leading-none text-sky-700"
        >
          🅰️{status.assists > 1 ? status.assists : ""}
        </span>
      )}
      <MatchCardBadges
        yellowCards={status.yellowCards}
        redCards={status.redCards}
        size="xs"
      />
      {!compact && status.subOutMinute !== undefined && (
        <SubTimeBadge direction="OUT" minute={status.subOutMinute} compact />
      )}
    </>
  );

  const captainBadge = status.isCaptain && (
    <span
      title="주장"
      className="inline-flex h-[16px] min-w-[16px] sm:h-[17px] sm:min-w-[17px] shrink-0 items-center justify-center rounded-md bg-[#0F172A] px-0.5 sm:px-1 text-[9.5px] sm:text-[10px] font-black text-white leading-none"
    >
      C
    </span>
  );

  const backNumberBadge = (
    <span
      style={getTeamBadgeStyle(teamColor)}
      className="inline-flex h-[17px] min-w-[18px] sm:h-[18px] sm:min-w-[20px] shrink-0 items-center justify-center rounded-md border border-transparent px-1 font-mono text-[10px] sm:text-[11px] font-black tabular-nums leading-none"
    >
      {player.backNumber}
    </span>
  );

  return (
    <button
      type="button"
      data-grid={player.grid}
      data-selected={isSelected ? "true" : "false"}
      title={`${displayName.full} (${getPositionFullLabel(player.position)})${
        status.isCaptain ? " · 주장" : ""
      }${holdingQty > 0 ? ` · 보유 ${holdingQty}주` : ""}`}
      onClick={() => onSelect(player)}
      className={`group relative flex shrink-0 grow-0 flex-col overflow-hidden rounded-xl border-[1.5px] bg-[#FFFFFF] text-left shadow-[0_3px_10px_rgba(15,23,42,0.07)] transition hover:-translate-y-0.5 hover:shadow-md focus:outline-none active:scale-[0.98] min-h-[68px] sm:min-h-[106px] xl:min-h-[98px] ${
        isDenseFiveCol
          ? "w-[min(140px,calc((100cqi-(var(--pitch-cols)-1)*4px)/var(--pitch-cols)))] sm:w-[min(158px,calc((100cqi-(var(--pitch-cols)-1)*8px)/var(--pitch-cols)))]"
          : "w-[min(140px,calc((100cqi-(var(--pitch-cols)-1)*6px)/var(--pitch-cols)))] sm:w-[min(158px,calc((100cqi-(var(--pitch-cols)-1)*10px)/var(--pitch-cols)))]"
      } ${
        isSelected
          ? "border-[#00985F] ring-2 ring-[#00985F]/40"
          : `${isPreMatch ? "border-[#D5DDE5]" : heat.borderClass} hover:border-[#00985F]`
      }`}
    >
      {/* Top status bar — strictly 1 line so all cards share uniform height */}
      {isPreMatch ? (
        <div className="flex w-full flex-nowrap items-center justify-between gap-1 whitespace-nowrap bg-[#EFF4F2] px-1 sm:px-2 py-1 text-[9.5px] sm:text-[11px] font-extrabold leading-none text-[#475569]">
          <span className="flex shrink-0 items-center gap-0.5 sm:hidden">
            {backNumberBadge}
          </span>
          <span className="truncate">기준가</span>
          {tier && (
            <span
              className={`hidden shrink-0 font-mono font-black tabular-nums sm:inline ${
                tier === "S" || tier === "A" ? "text-amber-700" : ""
              }`}
            >
              {tier}티어
            </span>
          )}
        </div>
      ) : (
        <div
          className={`flex w-full flex-nowrap items-center justify-between gap-1 whitespace-nowrap px-1 sm:px-2 py-1 font-mono text-[9.5px] sm:text-[11px] xl:text-[12px] tracking-tighter sm:tracking-tight font-black tabular-nums leading-none ${heat.headerClass}`}
        >
          <span className="flex shrink-0 items-center gap-0.5 sm:hidden">
            {backNumberBadge}
          </span>
          <span className="truncate">
            {isUp ? "+" : isDown ? "-" : ""}
            {/* < sm: one decimal from 10% up so "+12.34%" fits beside the jersey # */}
            <span className={Math.abs(pctNum) >= 10 ? "sm:hidden" : "hidden"}>
              {Math.abs(pctNum).toFixed(1)}
            </span>
            <span className={Math.abs(pctNum) >= 10 ? "hidden sm:inline" : ""}>
              {Math.abs(pctNum).toFixed(2)}
            </span>
            %
          </span>
          <span className="hidden shrink-0 opacity-95 sm:inline">
            ★{player.stats.rating.toFixed(1)}
          </span>
        </div>
      )}

      {/* Holdings marker (< sm): the "N주" chip does not fit, a dot keeps it visible */}
      {holdingQty > 0 && (
        <span
          aria-label={`보유 ${holdingQty}주`}
          className="absolute right-1 top-[29px] h-1.5 w-1.5 rounded-full bg-[#00985F] sm:hidden"
        />
      )}

      {/* Pure White Body */}
      <div className="flex w-full flex-1 flex-col gap-1 bg-[#FFFFFF] px-1.5 py-1.5 sm:px-2 sm:py-2 xl:px-2.5">
        {/* < sm: captain + full-width name (jersey # sits in the status bar) */}
        <div className="flex min-w-0 items-center gap-0.5 sm:hidden">
          {captainBadge}
          <p className="min-w-0 truncate text-[11px] font-black tracking-tight text-[#0F172A] leading-tight">
            {displayName.pitch}
          </p>
          {status.subOutMinute !== undefined && (
            <ArrowLeft
              aria-label={`${status.subOutMinute}' 교체 아웃`}
              className="h-3 w-3 shrink-0 text-[#BE123C]"
              strokeWidth={3}
            />
          )}
        </div>

        {/* >= sm: dedicated single-line meta row (uniform height across all 11 cards) */}
        <div className="hidden h-[18px] w-full flex-nowrap items-center justify-between gap-1 overflow-hidden sm:flex">
          <div className="flex flex-nowrap items-center gap-1 min-w-0">
            {backNumberBadge}
            {status.isCaptain && (
              <span data-testid="captain-badge" className="contents">
                {captainBadge}
              </span>
            )}
            {holdingQty > 0 && (
              <span className="inline-flex h-[17px] shrink-0 items-center justify-center rounded-md border border-[#6EE7B7] bg-[#ECFDF5] px-1 text-[10px] font-black text-[#007A4D] tabular-nums leading-none whitespace-nowrap">
                {holdingQty}주
              </span>
            )}
          </div>

          {hasEventBadges && (
            <div
              data-testid="pitch-goal-assist-badges"
              className="flex shrink-0 flex-nowrap items-center gap-1"
            >
              {renderEventBadges(false)}
            </div>
          )}
        </div>

        {/* >= sm: Player Name */}
        <p className="hidden truncate text-[13px] xl:text-[14px] font-black tracking-tight text-[#0F172A] leading-tight sm:block">
          {displayName.pitch}
        </p>

        {/* Bottom Row: position (>= sm) and price; event icons ride next to the price on < sm */}
        <div className="mt-auto flex w-full items-center justify-between gap-0.5 pt-0.5 sm:flex-col sm:items-start xl:flex-row xl:items-baseline xl:justify-between xl:gap-1">
          <span
            className={`hidden shrink-0 rounded border px-1 py-0.5 font-mono text-[10px] xl:text-[11px] font-black leading-none sm:inline-flex ${getPositionLineBadgeClass(player.position)}`}
          >
            {positionCode}
          </span>
          <span
            className={`shrink-0 whitespace-nowrap font-mono font-black text-[#0F172A] tabular-nums leading-tight ${
              isPreMatch
                ? "text-[11.5px] sm:text-[13px] xl:text-[14px]"
                : "text-[10.5px] sm:text-[12px] xl:text-[13px]"
            }`}
          >
            {displayPrice.toLocaleString()}
            <span className="ml-px font-bold text-[#475569]">P</span>
          </span>
          {hasEventBadges && (
            <span className="flex shrink-0 flex-nowrap items-center gap-0.5 sm:hidden">
              {renderEventBadges(true)}
            </span>
          )}
        </div>
      </div>
    </button>
  );
});

interface BenchPlayerRowProps {
  sub: Player;
  teamColor: string;
  holdingQty: number;
  status: PlayerMatchLineupStatus;
  isUpcoming?: boolean;
  priceSource?: OtherFixturePriceSource;
  isSelected?: boolean;
  onSelect: (player: Player, type: TradeType) => void;
}

const BenchPlayerRow = React.memo(function BenchPlayerRow({
  sub,
  teamColor,
  holdingQty,
  status,
  isUpcoming: isViewedMatchUpcoming = false,
  priceSource,
  isSelected = false,
  onSelect,
}: BenchPlayerRowProps) {
  const otherQuote = priceSource
    ? resolvePlayerQuote(priceSource.player, priceSource.status)
    : null;
  const isUpcoming = otherQuote ? otherQuote.isPreMatch : isViewedMatchUpcoming;
  const base = roundToTen(
    sub.basePrice ?? sub.openPrice ?? sub.initialPrice ?? sub.currentPrice
  );
  const open = isUpcoming
    ? base
    : roundToTen(sub.openPrice ?? sub.basePrice ?? sub.initialPrice);
  const hasPlayed =
    status.subInMinute !== undefined ||
    status.subOutMinute !== undefined ||
    status.goals > 0 ||
    status.assists > 0 ||
    status.yellowCards > 0 ||
    status.redCards > 0;
  const displayName = formatPlayerDisplayName(sub, "full");
  const positionCode = getPositionCode(sub.position);
  const benchPrice = isUpcoming
    ? base
    : hasPlayed
    ? roundToTen(sub.currentPrice)
    : open;
  const benchDiff = isUpcoming ? 0 : benchPrice - open;
  const benchPct = isUpcoming
    ? 0
    : hasPlayed
    ? calculateChangePercentFromOpen(benchPrice, open)
    : 0;
  const displayPrice = otherQuote ? otherQuote.currentPrice : benchPrice;
  const diff = otherQuote ? otherQuote.diff : benchDiff;
  const pctNum = otherQuote ? otherQuote.changePct : benchPct;
  const isUp = diff > 0;
  const heat = getPriceHeatmapStyles(pctNum);

  return (
    <div
      data-testid={`bench-row-${sub.id}`}
      onClick={() => onSelect(sub, "BUY")}
      className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-2.5 transition ${
        isSelected
          ? "bg-[#ECFDF5] ring-1 ring-[#6EE7B7]"
          : "hover:bg-[#F6F8F7]"
      }`}
    >
      {/* Left: Avatar + Name + Korean Position + Rating + Card Badges + Holdings */}
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <PlayerAvatar
          player={sub}
          teamColorOverride={teamColor}
          size={34}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] font-extrabold text-[#0F172A] truncate">
              {displayName}
            </span>
            <span
              className={`rounded-md border px-1.5 py-0.5 font-mono text-[11px] font-black leading-none ${getPositionLineBadgeClass(sub.position)}`}
            >
              {positionCode}
            </span>
            {!isUpcoming && (
              <span className="rounded-md bg-[#F6F8F7] border border-[#D5DDE5] px-1.5 py-0.5 font-mono text-[11px] font-extrabold text-[#0F172A] tabular-nums leading-none">
                ★ {sub.stats.rating.toFixed(1)}
              </span>
            )}
            <MatchCardBadges
              yellowCards={status.yellowCards}
              redCards={status.redCards}
              size="sm"
            />
            {status.goals > 0 && (
              <span className="text-[12px] font-bold text-[#0F172A]">
                ⚽{status.goals > 1 ? status.goals : ""}
              </span>
            )}
            {status.assists > 0 && (
              <span className="text-[12px] font-bold text-sky-700">
                🅰️{status.assists > 1 ? status.assists : ""}
              </span>
            )}
            {holdingQty > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded-full border border-[#6EE7B7] bg-[#ECFDF5] px-2 py-0.5 text-[11px] font-extrabold text-[#007A4D] leading-none">
                <ShoppingBag className="h-3 w-3" />
                {holdingQty}주
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Right: Substitution Badges + Price + Buy */}
      <div className="flex items-center gap-2 shrink-0">
        {(status.subInMinute !== undefined ||
          status.subOutMinute !== undefined) && (
          <div
            data-testid="bench-sub-badges"
            className="flex items-center gap-1"
          >
            {status.subInMinute !== undefined && (
              <SubTimeBadge direction="IN" minute={status.subInMinute} />
            )}
            {status.subOutMinute !== undefined && (
              <SubTimeBadge direction="OUT" minute={status.subOutMinute} />
            )}
          </div>
        )}

        <div className="text-right font-mono tabular-nums">
          <span className="text-[14px] font-black text-[#0F172A]">
            {displayPrice.toLocaleString()}P
          </span>
          {isUpcoming ? (
            <span className="ml-1.5 rounded-md border border-[#D5DDE5] bg-[#FFFFFF] px-1.5 py-0.5 font-sans text-[11px] font-extrabold text-[#475569]">
              기준가
            </span>
          ) : (
            <span
              className={`ml-1.5 rounded-md px-1.5 py-0.5 text-[11px] font-black ${heat.pillClass}`}
            >
              {isUp ? "+" : ""}
              {pctNum.toFixed(2)}%
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSelect(sub, "BUY");
          }}
          className={`shrink-0 rounded-lg border px-3 py-1.5 text-[12px] font-extrabold transition ${
            isSelected
              ? "border-[#00985F] bg-[#00985F] text-white hover:bg-[#007A4D]"
              : "border-[#6EE7B7] bg-[#FFFFFF] text-[#007A4D] hover:border-[#00985F] hover:bg-[#ECFDF5]"
          }`}
        >
          주문
        </button>
      </div>
    </div>
  );
});

type FormationDockTab = "ORDER" | "LINEUP";

interface FormationDockPanelProps {
  selectedPlayer: Player | null;
  resolvedStorePlayerId: string | null;
  matchCtx: ActiveMatchContext;
  startingPlayers: Player[];
  holdings: Record<string, Holding>;
  teamStatusById: Record<string, PlayerMatchLineupStatus>;
  teamColor: string;
  matchStatus: MatchStatus;
  otherFixturePriceById: Map<string, OtherFixturePriceSource>;
  isUpcoming: boolean;
  activeTab: FormationDockTab;
  onChangeTab: (tab: FormationDockTab) => void;
  onSelectFromList: (player: Player, openOrderTab: boolean) => void;
  onOpenAuthModal?: () => void;
}

/**
 * Sample E + Sample A Right Docking Panel inside Formation View:
 * - Tab 1 ("선택 선수 주문"): mini timeline chart, 3 key match stats, instant BUY/SELL order form, detail modal button
 * - Tab 2 ("선발 N명 시세"): starting XI sorted by change % descending, synced bidirectionally with the left pitch
 */
function FormationDockPanel({
  selectedPlayer,
  resolvedStorePlayerId,
  matchCtx,
  startingPlayers,
  holdings,
  teamStatusById,
  teamColor,
  matchStatus,
  otherFixturePriceById,
  isUpcoming,
  activeTab,
  onChangeTab,
  onSelectFromList,
  onOpenAuthModal,
}: FormationDockPanelProps) {
  const user = useTradeStore((s) => s.user);
  const cash = useTradeStore((s) => s.cash);
  const storePlayers = useTradeStore((s) => s.players);
  const watchlist = useTradeStore((s) => s.watchlist);
  const toggleWatchlist = useTradeStore((s) => s.toggleWatchlist);
  const selectPlayer = useTradeStore((s) => s.selectPlayer);
  const submitOrder = useTradeStore((s) => s.submitOrder);

  const [tradeType, setTradeType] = useState<TradeType>("BUY");
  const [quantity, setQuantity] = useState<number>(1);
  const [isSubmittingOrder, setIsSubmittingOrder] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);
  const [isCandleModalOpen, setIsCandleModalOpen] = useState<boolean>(false);
  const [isDetailModalOpen, setIsDetailModalOpen] = useState<boolean>(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Resolve against canonical store ID first (handles API-Football af-p-... merged into p-...)
  const liveSelectedPlayer = useMemo(() => {
    if (!selectedPlayer) return null;
    return (
      (resolvedStorePlayerId
        ? storePlayers.find((p) => p.id === resolvedStorePlayerId)
        : undefined) ??
      storePlayers.find((p) => p.id === selectedPlayer.id) ??
      selectedPlayer
    );
  }, [selectedPlayer, resolvedStorePlayerId, storePlayers]);

  const canonicalWatchId = resolvedStorePlayerId ?? liveSelectedPlayer?.id ?? "";

  useEffect(() => {
    setQuantity(1);
    setFeedback(null);
    setIsDetailModalOpen(false);
    setIsCandleModalOpen(false);
  }, [selectedPlayer?.id, resolvedStorePlayerId, tradeType]);

  const cbRemainingSec = getCircuitBreakerRemainingSec(
    liveSelectedPlayer?.lastMajorEventAt,
    nowMs
  );

  useEffect(() => {
    if (!liveSelectedPlayer?.lastMajorEventAt) return;
    if (getCircuitBreakerRemainingSec(liveSelectedPlayer.lastMajorEventAt) <= 0) {
      return;
    }
    const timer = setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (
        getCircuitBreakerRemainingSec(
          liveSelectedPlayer.lastMajorEventAt,
          current
        ) <= 0
      ) {
        clearInterval(timer);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [liveSelectedPlayer?.lastMajorEventAt]);

  const sortedStarters = useMemo(() => {
    const storeById = new Map(storePlayers.map((p) => [p.id, p] as const));
    return startingPlayers
      .map((p) => {
        const live = storeById.get(p.id) ?? p;
        const other = otherFixturePriceById.get(p.id);
        const quote = other
          ? resolvePlayerQuote(other.player, other.status)
          : resolvePlayerQuote(live, matchStatus);
        return {
          player: live,
          quote,
          status: teamStatusById[p.id],
        };
      })
      .sort((a, b) => {
        // Before kickoff every change is 0%, so rank by base price instead.
        if (isUpcoming) {
          return b.quote.currentPrice - a.quote.currentPrice;
        }
        if (b.quote.changePct !== a.quote.changePct) {
          return b.quote.changePct - a.quote.changePct;
        }
        return b.player.stats.rating - a.player.stats.rating;
      });
  }, [startingPlayers, storePlayers, matchStatus, otherFixturePriceById, teamStatusById, isUpcoming]);

  // Price, chart, and order execution all follow the player's own fixture
  // (`resolveMatchForPlayerView`). For a player listed in two fixtures (club and
  // national team) that can be a different, already live match than the one shown.
  const storeMatches = useTradeStore((s) => s.matches);
  const priceMatch = useMemo(
    () =>
      liveSelectedPlayer
        ? resolveMatchForPlayerView({
            player: liveSelectedPlayer,
            storeMatches,
            activeMatchContext: matchCtx,
            belongsToMatch: doesPlayerBelongToMatch,
          })
        : undefined,
    [liveSelectedPlayer, storeMatches, matchCtx]
  );
  const priceStatus: MatchStatus = priceMatch
    ? resolveMatchClock(priceMatch).status
    : matchStatus;
  const viewedMatchId =
    resolveSyncedMatchFromContext(matchCtx, storeMatches)?.id ?? matchCtx.matchId;
  const otherPriceMatch =
    priceMatch && priceMatch.id !== viewedMatchId && priceMatch.id !== matchCtx.matchId
      ? priceMatch
      : null;
  const isPriceMatchFinished = priceStatus === "FT";

  const selectedQuote = useMemo(
    () =>
      liveSelectedPlayer
        ? resolvePlayerQuote(liveSelectedPlayer, priceStatus)
        : null,
    [liveSelectedPlayer, priceStatus]
  );

  const selectedStatus = selectedPlayer
    ? teamStatusById[selectedPlayer.id] ??
      (liveSelectedPlayer ? teamStatusById[liveSelectedPlayer.id] : undefined)
    : undefined;
  const holdingQty =
    user && selectedPlayer
      ? holdings[canonicalWatchId]?.quantity ??
        holdings[selectedPlayer.id]?.quantity ??
        0
      : 0;
  const isWatched = canonicalWatchId
    ? watchlist.includes(canonicalWatchId) ||
      (selectedPlayer ? watchlist.includes(selectedPlayer.id) : false)
    : false;

  const basePrice = liveSelectedPlayer
    ? roundToTen(
        liveSelectedPlayer.basePrice ??
          liveSelectedPlayer.initialPrice ??
          liveSelectedPlayer.currentPrice
      )
    : 0;
  const capPrice = roundToTen(basePrice * (1 + WEIGHTS.CAP_LIMIT));
  const floorPrice = roundToTen(basePrice * (1 - WEIGHTS.CAP_LIMIT));
  const displayPrice = selectedQuote?.currentPrice ?? 0;
  const isAtUpperLimit = liveSelectedPlayer ? displayPrice >= capPrice : false;
  const isAtLowerLimit = liveSelectedPlayer ? displayPrice <= floorPrice : false;
  const maxBuyQty =
    user && displayPrice > 0 ? Math.floor(cash / Math.max(1, displayPrice)) : 0;
  const maxQty = tradeType === "BUY" ? maxBuyQty : holdingQty;
  const totalAmount = roundToTen(displayPrice * quantity);
  const isCircuitLocked = cbRemainingSec > 0;

  const handleSubmitOrder = async () => {
    if (!liveSelectedPlayer || isSubmittingOrder) return;
    if (!user) {
      onOpenAuthModal?.();
      return;
    }
    if (quantity <= 0) {
      setFeedback({ type: "error", text: "1주 이상 입력해주세요." });
      return;
    }
    if (isPriceMatchFinished) {
      setFeedback({
        type: "error",
        text: "경기 종료 · 거래 마감된 종목은 주문할 수 없습니다.",
      });
      return;
    }
    if (tradeType === "BUY" && isAtUpperLimit) {
      setFeedback({ type: "error", text: "상한가(+15%) 도달 · 매수 제한" });
      return;
    }
    if (tradeType === "SELL" && isAtLowerLimit) {
      setFeedback({ type: "error", text: "하한가(-15%) 도달 · 매도 제한" });
      return;
    }

    setIsSubmittingOrder(true);
    try {
      // Re-sync canonical store ID and this card's exact matchCtx right before submitting
      // so multi-expanded matches or merged API-Football IDs never misfire.
      const canonicalId = selectPlayer(liveSelectedPlayer, matchCtx);
      const res = await submitOrder(tradeType, canonicalId, quantity);
      setFeedback({
        type: res.success ? "success" : "error",
        text: res.message,
      });
    } finally {
      setIsSubmittingOrder(false);
    }
  };

  const selectedHeat = selectedQuote
    ? getPriceHeatmapStyles(selectedQuote.changePct)
    : null;
  const selectedTier = liveSelectedPlayer ? getTierConfig(basePrice) : null;
  const isSelectedGK = liveSelectedPlayer
    ? getPositionLine(liveSelectedPlayer.position) === "GK"
    : false;
  // `passAccuracy` is the accurate-pass count, so the rate needs the attempt total.
  const selectedPassesTotal = liveSelectedPlayer?.stats.passesTotal;
  const selectedAccuratePasses = liveSelectedPlayer?.stats.passAccuracy;
  const selectedPassRate =
    selectedPassesTotal !== undefined &&
    selectedPassesTotal > 0 &&
    selectedAccuratePasses !== undefined
      ? Math.round((Math.min(selectedAccuratePasses, selectedPassesTotal) / selectedPassesTotal) * 100)
      : undefined;
  const selectedGoals =
    selectedStatus?.goals ?? liveSelectedPlayer?.stats.goals ?? 0;
  const selectedAssists =
    selectedStatus?.assists ?? liveSelectedPlayer?.stats.assists ?? 0;

  const hasLiveStats =
    !isUpcoming ||
    selectedGoals > 0 ||
    selectedAssists > 0 ||
    (liveSelectedPlayer?.stats.shotsOnTarget ?? 0) > 0 ||
    (liveSelectedPlayer?.stats.keyPasses ?? 0) > 0 ||
    (liveSelectedPlayer?.stats.saves ?? 0) > 0;

  return (
    <>
      <aside
        data-testid="formation-dock-panel"
        className="flex flex-col overflow-clip rounded-2xl border-[1.5px] border-[#D5DDE5] bg-[#FFFFFF] shadow-[0_2px_8px_rgba(15,23,42,0.05)] lg:sticky lg:top-[132px] lg:max-h-[calc(100dvh-144px)]"
      >
        {/* Top Segmented Tabs: [선택 선수 주문 | 선발 11명 시세] (Pinned) */}
        <div
          role="tablist"
          aria-label="포메이션 우측 도킹 패널 탭"
          className="grid shrink-0 grid-cols-2 gap-1 border-b border-[#D5DDE5] bg-[#EFF4F2] p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "ORDER"}
            onClick={() => onChangeTab("ORDER")}
            className={`flex items-center justify-center gap-1.5 rounded-xl py-2 text-[13px] font-black transition ${
              activeTab === "ORDER"
                ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm ring-1 ring-[#D5DDE5]"
                : "text-[#475569] hover:text-[#0F172A]"
            }`}
          >
            <TrendingUp className="h-4 w-4 text-[#00985F]" />
            <span>선택 선수 주문</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "LINEUP"}
            onClick={() => onChangeTab("LINEUP")}
            className={`flex items-center justify-center gap-1.5 rounded-xl py-2 text-[13px] font-black tabular-nums transition ${
              activeTab === "LINEUP"
                ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm ring-1 ring-[#D5DDE5]"
                : "text-[#475569] hover:text-[#0F172A]"
            }`}
          >
            <ListOrdered className="h-4 w-4 text-[#00985F]" />
            <span>선발 {startingPlayers.length}명 시세</span>
          </button>
        </div>

        {/* Tab 1: Selected Player Instant Order & Compact Chart */}
        {activeTab === "ORDER" && (
          <>
            {!liveSelectedPlayer || !selectedQuote || !selectedHeat ? (
              <div className="p-4">
                <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-4 py-10 text-center">
                  <p className="text-[14px] font-extrabold text-[#0F172A]">
                    좌측 피치에서 선수를 선택해 주세요
                  </p>
                  <p className="mt-1 text-[12px] font-semibold text-[#475569]">
                    클릭 즉시 주문 패널과 미니 시세 차트가 표시됩니다.
                  </p>
                </div>
              </div>
            ) : (
              <>
                {/* Pinned Compact Player Identity + Live Price Strip (Never Scrolls Out of View) */}
                <div className="shrink-0 border-b border-[#D5DDE5] bg-[#FFFFFF] px-3.5 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setIsDetailModalOpen(true)}
                      aria-label={`${formatPlayerDisplayName(liveSelectedPlayer, "full")} 선수 상세 정보 보기`}
                      title="선수 상세 정보 보기"
                      className="group -m-1 flex min-w-0 items-center gap-2 rounded-xl p-1 text-left transition hover:bg-[#F6F8F7] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#00985F]/40"
                    >
                      <PlayerAvatar
                        player={liveSelectedPlayer}
                        teamColorOverride={teamColor}
                        size={38}
                      />
                      <span className="block min-w-0">
                        <span className="flex items-center gap-1 min-w-0">
                          <span className="truncate text-[14px] font-black text-[#0F172A] tracking-tight group-hover:underline group-hover:decoration-[#00985F] group-hover:underline-offset-2">
                            {formatPlayerDisplayName(liveSelectedPlayer, "full")}
                          </span>
                          <span className="shrink-0 rounded-md border border-[#D5DDE5] bg-[#EFF4F2] px-1.5 py-0.5 text-[10px] font-extrabold text-[#475569]">
                            {getPositionFullLabel(liveSelectedPlayer.position)}
                          </span>
                          {selectedTier && (
                            <span className="shrink-0 rounded-md border border-[#6EE7B7] bg-[#ECFDF5] px-1.5 py-0.5 font-mono text-[10px] font-black text-[#007A4D]">
                              {selectedTier.tier}티어
                            </span>
                          )}
                          <ChevronRight
                            aria-hidden="true"
                            className="h-4 w-4 shrink-0 text-[#475569] transition group-hover:translate-x-0.5 group-hover:text-[#00985F]"
                          />
                        </span>
                        <span className="mt-0.5 block truncate text-[11px] font-bold text-[#475569] tabular-nums">
                          #{liveSelectedPlayer.backNumber} · {liveSelectedPlayer.teamName}
                          {!selectedQuote.isPreMatch && (
                            <>
                              {" "}· 평점{" "}
                              <span className="font-mono font-black text-[#0F172A] tabular-nums">
                                ★ {liveSelectedPlayer.stats.rating.toFixed(1)}
                              </span>
                            </>
                          )}
                        </span>
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        canonicalWatchId && toggleWatchlist(canonicalWatchId)
                      }
                      aria-label={isWatched ? "관심선수 해제" : "관심선수 등록"}
                      title={isWatched ? "관심선수 해제" : "관심선수 등록"}
                      className="shrink-0 rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-1.5 text-[#475569] transition hover:border-[#00985F] hover:bg-[#FFFFFF]"
                    >
                      <Star
                        className={`h-4 w-4 ${
                          isWatched
                            ? "fill-amber-400 text-amber-400"
                            : "text-[#475569]"
                        }`}
                      />
                    </button>
                  </div>

                  {/* Unified Inline Price Row inside Pinned Strip */}
                  <div className="mt-2 flex items-baseline justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3 py-1.5">
                    <div className="tabular-nums whitespace-nowrap">
                      {selectedQuote.isPreMatch && (
                        <span className="mr-1.5 text-[12px] font-extrabold text-[#475569]">
                          기준가
                        </span>
                      )}
                      <span className="font-mono text-[20px] font-black tracking-tight text-[#0F172A]">
                        {displayPrice.toLocaleString()}
                      </span>
                      <span className="ml-0.5 text-[12px] font-extrabold text-[#475569]">
                        P
                      </span>
                    </div>
                    {selectedQuote.isPreMatch ? (
                      <span className="shrink-0 whitespace-nowrap rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-2 py-0.5 text-[12px] font-extrabold text-[#475569]">
                        킥오프 전 · 변동 없음
                      </span>
                    ) : (
                      <span
                        className={`shrink-0 whitespace-nowrap rounded-lg px-2 py-0.5 font-mono text-[12px] font-black tabular-nums ${selectedHeat.pillClass}`}
                      >
                        {selectedQuote.diff > 0 ? "+" : ""}
                        {selectedQuote.diff.toLocaleString()}P (
                        {selectedQuote.changePct > 0 ? "+" : ""}
                        {selectedQuote.changePct.toFixed(2)}%)
                      </span>
                    )}
                  </div>
                  {otherPriceMatch && (
                    <p
                      data-testid="dock-other-fixture-note"
                      className="mt-1.5 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[12px] font-bold leading-snug text-amber-950"
                    >
                      {otherPriceMatch.homeTeam.name} vs {otherPriceMatch.awayTeam.name}{" "}
                      {resolveMatchClock(otherPriceMatch).cardLabel} 기준 시세 · 주문도 이 가격으로 체결됩니다
                    </p>
                  )}
                </div>

                {/* Scrollable Body (Fits above-the-fold on 13.3" M1; smooth contained scroll when alerts/events expand) */}
                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] p-3 space-y-2.5">
                  {/* 1. Instant Order Form First (Immediately actionable without scrolling) */}
                  <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-3 space-y-2">
                    <div className="grid grid-cols-2 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] p-0.5 text-[13px] font-black">
                      <button
                        type="button"
                        onClick={() => setTradeType("BUY")}
                        className={`rounded-lg py-1.5 transition ${
                          tradeType === "BUY"
                            ? "bg-[#00985F] text-white shadow-sm"
                            : "text-[#475569] hover:text-[#0F172A]"
                        }`}
                      >
                        매수
                      </button>
                      <button
                        type="button"
                        onClick={() => setTradeType("SELL")}
                        className={`rounded-lg py-1.5 transition ${
                          tradeType === "SELL"
                            ? "bg-[#E11D48] text-white shadow-sm"
                            : "text-[#475569] hover:text-[#0F172A]"
                        }`}
                      >
                        매도
                      </button>
                    </div>

                    {isPriceMatchFinished && (
                      <div className="rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-3 py-1.5 text-[12px] font-bold text-[#475569]">
                        경기 종료 · 거래 마감 (주문 불가)
                      </div>
                    )}

                    {!isPriceMatchFinished && isCircuitLocked && (
                      <div className="flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3 py-1.5 text-[12px] font-bold text-amber-900 tabular-nums">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        <span>
                          서킷 브레이커 작동 중 ({cbRemainingSec}초 후 주문 가능)
                        </span>
                      </div>
                    )}

                    {!isPriceMatchFinished &&
                      ((tradeType === "BUY" && isAtUpperLimit) ||
                        (tradeType === "SELL" && isAtLowerLimit)) && (
                        <div className="flex items-center gap-1.5 rounded-xl border border-[#FDA4AF] bg-[#FFF1F2] px-3 py-1.5 text-[12px] font-bold text-[#BE123C] tabular-nums">
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                          <span>
                            {tradeType === "BUY"
                              ? `상한가(+15%, ${capPrice.toLocaleString()}P) 도달 · 매수 제한`
                              : `하한가(-15%, ${floorPrice.toLocaleString()}P) 도달 · 매도 제한`}
                          </span>
                        </div>
                      )}

                    {/* Quantity Stepper */}
                    <div className="flex items-center justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3 py-1.5">
                      <span className="text-[12px] font-extrabold text-[#475569]">
                        주문 수량
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          aria-label="수량 감소"
                          onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                          className="flex h-7 w-7 items-center justify-center rounded-lg border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] hover:bg-[#D5DDE5]/60"
                        >
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                        <input
                          type="number"
                          min={1}
                          max={Math.max(1, maxQty || 999)}
                          value={quantity}
                          onChange={(e) =>
                            setQuantity(Math.max(1, Number(e.target.value) || 1))
                          }
                          className="w-14 text-center font-mono text-[14px] font-black text-[#0F172A] tabular-nums focus:outline-none"
                        />
                        <button
                          type="button"
                          aria-label="수량 증가"
                          onClick={() =>
                            setQuantity((q) =>
                              Math.min(Math.max(1, maxQty || 999), q + 1)
                            )
                          }
                          className="flex h-7 w-7 items-center justify-center rounded-lg border border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A] hover:bg-[#D5DDE5]/60"
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Quick % Buttons */}
                    <div className="grid grid-cols-4 gap-1.5">
                      {[
                        { label: "10%", ratio: 0.1 },
                        { label: "25%", ratio: 0.25 },
                        { label: "50%", ratio: 0.5 },
                        { label: "최대", ratio: 1 },
                      ].map((btn) => (
                        <button
                          key={btn.label}
                          type="button"
                          disabled={!user || maxQty <= 0}
                          onClick={() =>
                            setQuantity(Math.max(1, Math.floor(maxQty * btn.ratio)))
                          }
                          className="rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] py-1 text-[12px] font-extrabold text-[#475569] transition hover:border-[#00985F] hover:text-[#0F172A] disabled:opacity-40"
                        >
                          {btn.label}
                        </button>
                      ))}
                    </div>

                    {/* Balance & Total */}
                    <div className="space-y-1 text-[12px] font-bold text-[#475569]">
                      <div className="flex justify-between">
                        <span>
                          {tradeType === "BUY" ? "주문 가능 포인트" : "보유 수량"}
                        </span>
                        <span className="font-mono font-black text-[#0F172A] tabular-nums">
                          {user
                            ? tradeType === "BUY"
                              ? `${cash.toLocaleString()}P`
                              : `${holdingQty}주`
                            : "로그인 필요"}
                        </span>
                      </div>
                      <div className="flex justify-between border-t border-[#D5DDE5] pt-1 text-[13px] font-black text-[#0F172A]">
                        <span>예상 주문 금액</span>
                        <span className="font-mono text-[14px] tabular-nums">
                          {totalAmount.toLocaleString()}P
                        </span>
                      </div>
                    </div>

                    {feedback && (
                      <div
                        className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-[12px] font-bold ${
                          feedback.type === "success"
                            ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
                            : "border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]"
                        }`}
                      >
                        {feedback.type === "success" ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0" />
                        ) : (
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                        )}
                        <span>{feedback.text}</span>
                      </div>
                    )}

                    {user ? (
                      <button
                        type="button"
                        disabled={
                          isSubmittingOrder ||
                          isPriceMatchFinished ||
                          isCircuitLocked ||
                          (tradeType === "BUY" && isAtUpperLimit) ||
                          (tradeType === "SELL" &&
                            (isAtLowerLimit || holdingQty <= 0))
                        }
                        onClick={handleSubmitOrder}
                        className={`flex h-10 w-full items-center justify-center rounded-xl text-[13px] font-black text-white shadow-sm transition active:scale-[0.99] disabled:opacity-45 ${
                          tradeType === "BUY"
                            ? "bg-[#00985F] hover:bg-[#007A4D]"
                            : "bg-[#E11D48] hover:bg-[#BE123C]"
                        }`}
                      >
                        {isPriceMatchFinished
                          ? "경기 종료 · 거래 마감"
                          : tradeType === "BUY"
                          ? isAtUpperLimit
                            ? "상한가 도달 · 매수 제한"
                            : `${resolvePlayerDisplayName(liveSelectedPlayer).pitch} · ${quantity}주 즉시 매수`
                          : isAtLowerLimit
                          ? "하한가 도달 · 매도 제한"
                          : `${resolvePlayerDisplayName(liveSelectedPlayer).pitch} · ${quantity}주 즉시 매도`}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onOpenAuthModal?.()}
                        className="flex h-10 w-full items-center justify-center gap-1.5 rounded-xl bg-[#00985F] text-[13px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D]"
                      >
                        <Lock className="h-4 w-4" />
                        <span>로그인 후 즉시 주문하기</span>
                        <LogIn className="h-4 w-4" />
                      </button>
                    )}
                  </div>

                  {/* 2. Compact Inline Mini Price Chart */}
                  <LazyMatchTimelineChart
                    player={liveSelectedPlayer}
                    compact
                    onOpenFullScreenCandle={() => setIsCandleModalOpen(true)}
                  />

                  {/* 3. Key Match Stats 3-Cell Grid (Hidden in PRE when all 0 to eliminate dead height) */}
                  {hasLiveStats && (
                    <div className="grid grid-cols-3 gap-1.5">
                      <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-2 py-1.5 text-center">
                        <span className="block text-[11px] font-bold text-[#475569]">
                          득점 / 도움
                        </span>
                        <strong className="mt-0.5 block font-mono text-[14px] font-black text-[#0F172A] tabular-nums">
                          {selectedGoals} / {selectedAssists}
                        </strong>
                      </div>
                      <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-2 py-1.5 text-center">
                        <span className="block text-[11px] font-bold text-[#475569]">
                          {isSelectedGK ? "선방" : "유효슈팅"}
                        </span>
                        <strong className="mt-0.5 block font-mono text-[14px] font-black text-[#0F172A] tabular-nums">
                          {isSelectedGK
                            ? `${liveSelectedPlayer.stats.saves ?? 0}회`
                            : `${liveSelectedPlayer.stats.shotsOnTarget}회`}
                        </strong>
                      </div>
                      <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-2 py-1.5 text-center">
                        <span className="block text-[11px] font-bold text-[#475569]">
                          {selectedPassRate !== undefined ? "패스 성공률" : "키패스"}
                        </span>
                        <strong className="mt-0.5 block font-mono text-[14px] font-black text-[#0F172A] tabular-nums">
                          {selectedPassRate !== undefined
                            ? `${selectedPassRate}%`
                            : `${liveSelectedPlayer.stats.keyPasses}회`}
                        </strong>
                      </div>
                    </div>
                  )}

                  {/* 4. Detail Chart & History Modal Trigger */}
                  <button
                    type="button"
                    onClick={() => setIsDetailModalOpen(true)}
                    className="flex h-9 w-full items-center justify-center gap-1.5 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-3 text-[12px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#ECFDF5]"
                  >
                    <BarChart3 className="h-4 w-4 text-[#00985F]" />
                    <span>상세 차트 · 스탯 히스토리 보기</span>
                  </button>
                </div>
              </>
            )}
          </>
        )}

        {/* Tab 2: Starting XI Live Quotes Sorted by Change % (Sample A) */}
        {activeTab === "LINEUP" && (
          <div className="flex min-h-0 flex-1 flex-col divide-y divide-[#EFF4F2]">
            <div className="flex shrink-0 items-center justify-between bg-[#F6F8F7] px-4 py-2 text-[12px] font-bold text-[#475569] tabular-nums">
              <span>
                선발 {startingPlayers.length}명 {isUpcoming ? "장전 기준가" : "실시간 시세"}
              </span>
              <span>{isUpcoming ? "기준가 높은 순" : "등락률 높은 순"}</span>
            </div>

            {sortedStarters.length === 0 ? (
              <div className="px-4 py-10 text-center text-[13px] font-semibold text-[#475569]">
                선발 라인업 정보가 없습니다.
              </div>
            ) : (
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] divide-y divide-[#EFF4F2]">
                {sortedStarters.map(({ player, quote, status }) => {
                  const isRowSelected =
                    selectedPlayer?.id === player.id ||
                    liveSelectedPlayer?.id === player.id;
                  const heat = getPriceHeatmapStyles(quote.changePct);
                  const isUp = quote.changePct > 0;
                  const positionCode = getPositionCode(player.position);
                  const qty = user ? holdings[player.id]?.quantity ?? 0 : 0;

                  return (
                    <div
                      key={player.id}
                      onClick={() => onSelectFromList(player, false)}
                      className={`flex cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 transition ${
                        isRowSelected
                          ? "bg-[#ECFDF5] border-l-[3px] border-l-[#00985F]"
                          : "hover:bg-[#F6F8F7]"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span
                            style={getTeamBadgeStyle(teamColor)}
                            className="inline-flex h-5 min-w-[22px] shrink-0 items-center justify-center rounded-md border border-transparent px-1 font-mono text-[11px] font-black tabular-nums"
                          >
                            {player.backNumber}
                          </span>
                          <span className="truncate text-[13px] font-black text-[#0F172A]">
                            {formatPlayerDisplayName(player, "full")}
                          </span>
                          {status?.goals ? (
                            <span className="text-[11px] font-bold">
                              ⚽{status.goals > 1 ? status.goals : ""}
                            </span>
                          ) : null}
                          {status?.assists ? (
                            <span className="text-[11px] font-bold text-sky-700">
                              🅰️{status.assists > 1 ? status.assists : ""}
                            </span>
                          ) : null}
                          {status && (
                            <MatchCardBadges
                              yellowCards={status.yellowCards}
                              redCards={status.redCards}
                              size="xs"
                            />
                          )}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
                          <span
                            className={`rounded-md border px-1.5 py-0.5 font-mono text-[11px] font-black leading-none ${getPositionLineBadgeClass(player.position)}`}
                          >
                            {positionCode}
                          </span>
                          {!quote.isPreMatch && (
                            <>
                              <span>·</span>
                              <span className="font-mono font-extrabold text-[#0F172A] tabular-nums">
                                ★ {player.stats.rating.toFixed(1)}
                              </span>
                            </>
                          )}
                          {qty > 0 && (
                            <span className="rounded-md bg-[#ECFDF5] border border-[#6EE7B7] px-1.5 py-0.5 text-[11px] font-extrabold text-[#007A4D] tabular-nums">
                              보유 {qty}주
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <div className="text-right font-mono tabular-nums">
                          <p className="text-[14px] font-black text-[#0F172A]">
                            {quote.currentPrice.toLocaleString()}P
                          </p>
                          {quote.isPreMatch ? (
                            <span className="inline-block rounded-md border border-[#D5DDE5] bg-[#FFFFFF] px-1.5 py-0.5 font-sans text-[11px] font-extrabold text-[#475569]">
                              {getTierConfig(quote.basePrice).tier}티어
                            </span>
                          ) : (
                            <span
                              className={`inline-block rounded-md px-1.5 py-0.5 text-[11px] font-black ${heat.pillClass}`}
                            >
                              {isUp ? "+" : ""}
                              {quote.changePct.toFixed(2)}%
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectFromList(player, true);
                          }}
                          className={`rounded-lg border px-2.5 py-1.5 text-[12px] font-extrabold transition active:scale-95 ${
                            isRowSelected
                              ? "border-[#00985F] bg-[#00985F] text-white hover:bg-[#007A4D]"
                              : "border-[#6EE7B7] bg-[#FFFFFF] text-[#007A4D] hover:border-[#00985F] hover:bg-[#ECFDF5]"
                          }`}
                        >
                          주문
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </aside>

      {liveSelectedPlayer && (
        <>
          <LazyFullScreenCandleChartModal
            player={liveSelectedPlayer}
            isOpen={isCandleModalOpen}
            onClose={() => setIsCandleModalOpen(false)}
            onSelectTrade={(_p, type) => {
              setTradeType(type);
              setIsCandleModalOpen(false);
            }}
          />
          <LazyPlayerDetailModal
            player={liveSelectedPlayer}
            isOpen={isDetailModalOpen}
            onClose={() => setIsDetailModalOpen(false)}
          />
        </>
      )}
    </>
  );
}

export interface FormationPitchContentProps {
  match: Match;
  players: Player[];
  holdings: Record<string, Holding>;
  providerEventsByPlayer?: Record<string, PlayerEvent[]>;
  isLoadingDetail?: boolean;
  onSelectPlayerTrade: (
    player: Player,
    type: TradeType,
    matchContext?: ActiveMatchContext
  ) => void;
  onTrackRecentPlayer?: (playerId: string) => void;
  onCloseGlobalTradeDock?: () => void;
  isGlobalDockOpen?: boolean;
  onOpenAuthModal?: () => void;
  onCollapseInline?: () => void;
}

function isMobileViewport(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 1023px)").matches
  );
}

export function FormationPitchContent({
  match,
  players,
  holdings,
  providerEventsByPlayer,
  isLoadingDetail = false,
  onSelectPlayerTrade,
  onTrackRecentPlayer,
  onCloseGlobalTradeDock,
  isGlobalDockOpen = false,
  onOpenAuthModal,
  onCollapseInline,
}: FormationPitchContentProps) {
  const storeMatches = useTradeStore((s) => s.matches);
  const selectPlayer = useTradeStore((s) => s.selectPlayer);
  const syncedMatch = useMemo(
    () => resolveSyncedMatch(match, storeMatches),
    [match, storeMatches]
  );
  const clock = useMemo(() => resolveMatchClock(syncedMatch), [syncedMatch]);

  const [selectedSide, setSelectedSide] = useState<"HOME" | "AWAY">("HOME");
  const [isBenchOpen, setIsBenchOpen] = useState<boolean>(true);
  const [dockTab, setDockTab] = useState<FormationDockTab>("ORDER");
  // Keep original lineup player ID separate from canonical store ID returned by selectPlayer()
  const [dockDisplayId, setDockDisplayId] = useState<string | null>(null);
  const [dockStoreId, setDockStoreId] = useState<string | null>(null);
  const [isDesktopSplit, setIsDesktopSplit] = useState<boolean>(true);
  const [is2xlSplit, setIs2xlSplit] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mqLg = window.matchMedia("(min-width: 1024px)");
    const mq2xl = window.matchMedia("(min-width: 1536px)");
    const update = () => {
      setIsDesktopSplit(mqLg.matches);
      setIs2xlSplit(mq2xl.matches);
    };
    update();
    mqLg.addEventListener("change", update);
    mq2xl.addEventListener("change", update);
    return () => {
      mqLg.removeEventListener("change", update);
      mq2xl.removeEventListener("change", update);
    };
  }, []);
  const showInlineDock = isDesktopSplit && (!isGlobalDockOpen || is2xlSplit);

  const resolvedTeamColors = useMemo(
    () => resolveMatchTeamColors(syncedMatch.homeTeam, syncedMatch.awayTeam),
    [syncedMatch.homeTeam, syncedMatch.awayTeam]
  );
  const activeTeamColor =
    selectedSide === "HOME"
      ? resolvedTeamColors.homeColor
      : resolvedTeamColors.awayColor;

  const activeTeam =
    selectedSide === "HOME" ? syncedMatch.homeTeam : syncedMatch.awayTeam;

  const handleSelectTeam = useCallback((side: "HOME" | "AWAY") => {
    setSelectedSide(side);
    setDockDisplayId(null);
    setDockStoreId(null);
  }, []);

  useEffect(() => {
    setSelectedSide("HOME");
    setIsBenchOpen(true);
    setDockDisplayId(null);
    setDockStoreId(null);
    setDockTab("ORDER");
    onCloseGlobalTradeDock?.();
  }, [syncedMatch.id, onCloseGlobalTradeDock]);

  const currentTeamLineup = useMemo(
    () =>
      buildTeamLineupForMatch(syncedMatch, selectedSide, players, {
        isNationalTeamMatch,
        doesPlayerBelongToTeam,
      }),
    [syncedMatch, selectedSide, players]
  );
  const benchPlayers = currentTeamLineup.benchLineup;
  const formationLabel = currentTeamLineup.formation;

  const isUpcoming = clock.isUpcoming;
  const matchCtx = useMemo(
    () => buildActiveMatchContext(syncedMatch),
    [syncedMatch]
  );

  const startingPlayers = useMemo(
    () => currentTeamLineup.startingLineup.slice(0, 11),
    [currentTeamLineup]
  );

  // Players listed in two fixtures trade on one stored price that follows the
  // stored player's own fixture; show that quote instead of this fixture's state.
  const storePlayersForPrice = useTradeStore((s) => s.players);
  const otherFixturePriceById = useMemo(() => {
    const result = new Map<string, OtherFixturePriceSource>();
    for (const p of [...startingPlayers, ...benchPlayers]) {
      const idx = findStorePlayerIndex(storePlayersForPrice, p);
      if (idx === -1) continue;
      const stored = storePlayersForPrice[idx];
      if (!stored.matchId || stored.matchId === syncedMatch.id || stored.matchId === match.id) {
        continue;
      }
      const priceMatch = resolveMatchForPlayerView({
        player: stored,
        storeMatches,
        activeMatchContext: matchCtx,
        belongsToMatch: doesPlayerBelongToMatch,
      });
      if (!priceMatch || priceMatch.id === syncedMatch.id) continue;
      result.set(p.id, {
        player: stored,
        status: resolveMatchClock(priceMatch).status,
      });
    }
    return result;
  }, [startingPlayers, benchPlayers, storePlayersForPrice, storeMatches, matchCtx, syncedMatch.id, match.id]);

  const allTeamPlayers = useMemo(
    () => [...startingPlayers, ...benchPlayers],
    [startingPlayers, benchPlayers]
  );

  // Pick a sensible default docked player (top mover in current team) when switching team/match
  const defaultDockPlayer = useMemo(() => {
    if (startingPlayers.length === 0) return null;
    let best = startingPlayers[0];
    let bestPct = -Infinity;
    for (const p of startingPlayers) {
      const q = resolvePlayerQuote(p, clock.status);
      if (q.changePct > bestPct) {
        bestPct = q.changePct;
        best = p;
      }
    }
    return best;
  }, [startingPlayers, clock.status]);

  const selectedDockPlayer = useMemo(() => {
    if (dockDisplayId) {
      const found = allTeamPlayers.find((p) => p.id === dockDisplayId);
      if (found) return found;
    }
    return defaultDockPlayer;
  }, [dockDisplayId, allTeamPlayers, defaultDockPlayer]);

  // Sync selected/default docked player into store and retain canonical store ID
  useEffect(() => {
    if (selectedDockPlayer) {
      const resolvedId = selectPlayer(selectedDockPlayer, matchCtx);
      setDockStoreId(resolvedId);
    }
  }, [selectedDockPlayer, matchCtx, selectPlayer]);

  // Desktop: update inline right dock + record recent player + close duplicate global dock
  // Mobile (< lg): open TradeBottomSheet immediately so user never misses off-screen dock
  const handleSelectPitchPlayer = useCallback(
    (player: Player) => {
      setDockDisplayId(player.id);
      if (isMobileViewport()) {
        onSelectPlayerTrade(player, "BUY", matchCtx);
        return;
      }
      onCloseGlobalTradeDock?.();
      const resolvedId = selectPlayer(player, matchCtx);
      setDockStoreId(resolvedId);
      onTrackRecentPlayer?.(resolvedId);
      setDockTab("ORDER");
    },
    [selectPlayer, matchCtx, onSelectPlayerTrade, onCloseGlobalTradeDock, onTrackRecentPlayer]
  );

  const handleSelectFromLineupList = useCallback(
    (player: Player, openOrderTab: boolean) => {
      setDockDisplayId(player.id);
      if (isMobileViewport() && openOrderTab) {
        onSelectPlayerTrade(player, "BUY", matchCtx);
        return;
      }
      onCloseGlobalTradeDock?.();
      const resolvedId = selectPlayer(player, matchCtx);
      setDockStoreId(resolvedId);
      onTrackRecentPlayer?.(resolvedId);
      if (openOrderTab) {
        setDockTab("ORDER");
      }
    },
    [selectPlayer, matchCtx, onSelectPlayerTrade, onCloseGlobalTradeDock, onTrackRecentPlayer]
  );

  const handleSelectBenchPlayer = useCallback(
    (player: Player, type: TradeType) => {
      setDockDisplayId(player.id);
      if (isMobileViewport()) {
        onSelectPlayerTrade(player, type, matchCtx);
        return;
      }
      onCloseGlobalTradeDock?.();
      const resolvedId = selectPlayer(player, matchCtx);
      setDockStoreId(resolvedId);
      onTrackRecentPlayer?.(resolvedId);
      setDockTab("ORDER");
    },
    [selectPlayer, matchCtx, onSelectPlayerTrade, onCloseGlobalTradeDock, onTrackRecentPlayer]
  );

  const teamStatusById = useMemo(() => {
    const rawMap: Record<string, PlayerMatchLineupStatus> = {};
    const orderedIds: string[] = [];
    for (const p of allTeamPlayers) {
      orderedIds.push(p.id);
      const lineupEntry = findLineupEntryForPlayer(p, syncedMatch, selectedSide);
      const entryId =
        lineupEntry?.id !== undefined ? String(lineupEntry.id) : undefined;
      const entryExtId =
        lineupEntry?.externalId !== undefined
          ? String(lineupEntry.externalId)
          : undefined;
      const matchedProviderEvents =
        providerEventsByPlayer?.[p.id] ??
        (entryId ? providerEventsByPlayer?.[entryId] : undefined) ??
        (entryExtId ? providerEventsByPlayer?.[entryExtId] : undefined);
      rawMap[p.id] = resolvePlayerMatchStatus({
        player: p,
        match: syncedMatch,
        lineupEntry,
        providerPlayerEvents: matchedProviderEvents,
        teamSide: selectedSide,
      });
    }
    return reconcileTeamGoalMarkers(orderedIds, rawMap, activeTeam.score);
  }, [
    allTeamPlayers,
    syncedMatch,
    providerEventsByPlayer,
    selectedSide,
    activeTeam.score,
  ]);

  const { homeManager, awayManager } = useMemo(
    () => resolveMatchManagers(syncedMatch),
    [syncedMatch]
  );

  const startingRows = useMemo(
    () => buildFormationRows(startingPlayers, formationLabel),
    [startingPlayers, formationLabel]
  );
  const maxRowCols = useMemo(
    () => Math.max(4, ...startingRows.map((r) => r.length)),
    [startingRows]
  );
  const isDenseFiveCol = maxRowCols >= 5;

  return (
    <div className="space-y-4">
      {/* Top Team Switcher + Heatmap Legend + Collapse */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="grid flex-1 min-w-[260px] grid-cols-2 rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] p-1 text-[12px] sm:text-[13px] font-extrabold">
          <button
            type="button"
            onClick={() => handleSelectTeam("HOME")}
            className={`flex min-w-0 items-center justify-center gap-1 sm:gap-1.5 rounded-lg py-2 px-1.5 sm:px-2.5 transition ${
              selectedSide === "HOME"
                ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm"
                : "text-[#475569] hover:text-[#0F172A]"
            }`}
          >
            <span
              style={{
                backgroundColor: resolvedTeamColors.homeColor,
                ...(isLightTeamColor(resolvedTeamColors.homeColor)
                  ? { boxShadow: "inset 0 0 0 1px rgba(15,23,42,0.3)" }
                  : {}),
              }}
              className="h-2.5 w-2.5 shrink-0 rounded-full"
            />
            <span className="truncate">{syncedMatch.homeTeam.name}</span>
            <span className="shrink-0 whitespace-nowrap font-mono text-[12px] font-bold text-[#475569] tabular-nums">
              ({resolvePitchFormationLabel(syncedMatch.homeTeam.formation, "HOME")})
            </span>
          </button>

          <button
            type="button"
            onClick={() => handleSelectTeam("AWAY")}
            className={`flex min-w-0 items-center justify-center gap-1 sm:gap-1.5 rounded-lg py-2 px-1.5 sm:px-2.5 transition ${
              selectedSide === "AWAY"
                ? "bg-[#FFFFFF] text-[#0F172A] shadow-sm"
                : "text-[#475569] hover:text-[#0F172A]"
            }`}
          >
            <span
              style={{
                backgroundColor: resolvedTeamColors.awayColor,
                ...(isLightTeamColor(resolvedTeamColors.awayColor)
                  ? { boxShadow: "inset 0 0 0 1px rgba(15,23,42,0.3)" }
                  : {}),
              }}
              title={
                resolvedTeamColors.awayUsedAlternate
                  ? "홈팀 대표색과 겹쳐 원정 유니폼 색상을 적용했습니다"
                  : undefined
              }
              className="h-2.5 w-2.5 shrink-0 rounded-full"
            />
            <span className="truncate">{syncedMatch.awayTeam.name}</span>
            <span className="shrink-0 whitespace-nowrap font-mono text-[12px] font-bold text-[#475569] tabular-nums">
              ({resolvePitchFormationLabel(syncedMatch.awayTeam.formation, "AWAY")})
            </span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          {/* Price-change legend; hidden before kickoff because every card is neutral then */}
          <div
            className={`hidden items-center gap-2 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3 py-1.5 text-[11px] font-extrabold text-[#475569] ${
              isUpcoming ? "" : "md:flex"
            }`}
          >
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-sm bg-[#00985F]" />
              급등 +5%↑
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-sm border border-[#6EE7B7] bg-[#D8F5E7]" />
              상승
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-sm border border-[#FDA4AF] bg-[#FFE4E8]" />
              하락
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-sm bg-[#E11D48]" />
              급락 -4%↓
            </span>
          </div>

          {onCollapseInline && (
            <button
              type="button"
              onClick={onCollapseInline}
              className="shrink-0 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3.5 py-2 text-[13px] font-extrabold text-[#475569] transition hover:border-[#0F172A] hover:text-[#0F172A]"
            >
              접기
            </button>
          )}
        </div>
      </div>

      {/* Balanced 2-Column Responsive Split: Left = Pitch + Bench/Managers, Right = Sticky Viewport-Capped Dock */}
      <div
        data-testid="formation-split-grid"
        className={`grid grid-cols-1 gap-4 items-start ${
          isGlobalDockOpen
            ? "2xl:grid-cols-[minmax(0,1.35fr)_minmax(360px,410px)]"
            : "lg:grid-cols-[minmax(0,1fr)_minmax(332px,368px)] xl:grid-cols-[minmax(0,1.42fr)_minmax(380px,424px)] 2xl:grid-cols-[minmax(0,1.52fr)_minmax(400px,448px)]"
        }`}
      >
        {/* Left Column: Tactical Pitch + Collapsible Bench & Managers (Eliminates empty vertical void) */}
        <div className="space-y-3 min-w-0">
          <div className="space-y-2 min-w-0">
            <div className="flex items-center justify-between gap-2 px-1 text-[12px] sm:text-[13px] text-[#475569]">
              <span className="flex min-w-0 items-center gap-1.5 font-bold">
                {isUpcoming ? (
                  <span
                    title="킥오프 45분 전 공식 라인업이 확정됩니다"
                    className="shrink-0 whitespace-nowrap rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-[12px] font-extrabold text-amber-950"
                  >
                    예상 선발
                  </span>
                ) : (
                  <Sparkles className="h-4 w-4 shrink-0 text-[#00985F]" />
                )}
                <span className="hidden lg:inline truncate">
                  선수를 클릭하면 우측 도킹 패널에서 바로 차트·주문이 갱신됩니다
                </span>
                <span className="lg:hidden truncate">
                  선수를 터치하면 바로 주문 시트가 열립니다
                </span>
              </span>
              <span className="shrink-0 font-mono text-[13px] font-black text-[#0F172A] tabular-nums">
                {formationLabel} · {startingPlayers.length}명
              </span>
            </div>

            <div className="relative w-full overflow-hidden rounded-2xl border-[1.5px] border-[#9BD8BA] bg-gradient-to-b from-[#E3F5EC] via-[#EDF9F3] to-[#E3F5EC]">
              {/* Crisp White Pitch Markings */}
              <div className="pointer-events-none absolute inset-2.5 sm:inset-3.5 rounded-xl border-[1.5px] border-white/90">
                <div className="mx-auto h-14 sm:h-16 w-40 sm:w-52 border-x-[1.5px] border-b-[1.5px] border-white/90" />
                <div className="mx-auto -mt-14 sm:-mt-16 h-6 w-20 sm:w-24 border-x-[1.5px] border-b-[1.5px] border-white/90" />
                <div className="absolute left-0 right-0 top-1/2 -translate-y-1/2 border-t-[1.5px] border-white/90" />
                <div className="absolute left-1/2 top-1/2 h-20 w-20 sm:h-24 sm:w-24 -translate-x-1/2 -translate-y-1/2 rounded-full border-[1.5px] border-white/90" />
                <div className="absolute left-1/2 top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white/90" />
                <div className="absolute bottom-0 left-1/2 h-14 sm:h-16 w-40 sm:w-52 -translate-x-1/2 border-x-[1.5px] border-t-[1.5px] border-white/90" />
                <div className="absolute bottom-0 left-1/2 h-6 w-20 sm:w-24 -translate-x-1/2 border-x-[1.5px] border-t-[1.5px] border-white/90" />
              </div>

              {/* Players Positioned by Preserved Formation Rows (Container-Query Uniform Card Sizing) */}
              <div
                style={
                  {
                    "--pitch-cols": maxRowCols,
                  } as React.CSSProperties
                }
                className={`relative z-10 flex flex-col justify-between gap-2.5 sm:gap-3.5 py-3.5 sm:py-5 px-2 sm:px-3.5 [container-type:inline-size] ${
                  startingRows.length >= 5
                    ? "min-h-[470px] sm:min-h-[520px]"
                    : "min-h-[420px] sm:min-h-[468px]"
                }`}
              >
                {startingRows.length === 0 ? (
                  <div className="my-auto mx-auto max-w-[320px] rounded-2xl border border-[#9BD8BA] bg-[#FFFFFF]/95 px-5 py-6 text-center shadow-sm">
                    <p className="text-[14px] font-black text-[#0F172A]">
                      {isLoadingDetail
                        ? "공식 선발 라인업을 불러오는 중..."
                        : isUpcoming
                        ? "공식 선발 라인업 발표 전입니다"
                        : "공식 선발 라인업 정보 없음"}
                    </p>
                    <p className="mt-1.5 text-[12px] font-semibold text-[#475569] leading-relaxed">
                      {isLoadingDetail
                        ? "API-Football에서 선발·교체 명단과 경기 이벤트를 조회하고 있습니다."
                        : isUpcoming
                        ? "킥오프 약 45분 전 공식 라인업이 공개되면 실제 출전 명단이 자동으로 표시됩니다."
                        : "이 경기는 API에서 공식 선발 라인업이 제공되지 않았습니다."}
                    </p>
                  </div>
                ) : (
                  startingRows.map((row, rowIdx) => (
                    <div
                      key={`${selectedSide}-row-${rowIdx}`}
                      data-formation-row={rowIdx}
                      className={`flex items-stretch justify-around ${
                        isDenseFiveCol ? "gap-1 sm:gap-2" : "gap-1.5 sm:gap-2.5"
                      }`}
                    >
                      {row.map((player) => (
                        <PitchPlayerNode
                          key={`${player.id}-${player.position}`}
                          player={player}
                          teamColor={activeTeamColor}
                          holdingQty={holdings[player.id]?.quantity ?? 0}
                          status={
                            teamStatusById[player.id] ??
                            resolvePlayerMatchStatus({
                              player,
                              match: syncedMatch,
                              providerPlayerEvents:
                                providerEventsByPlayer?.[player.id],
                              teamSide: selectedSide,
                            })
                          }
                          matchStatus={clock.status}
                          priceSource={otherFixturePriceById.get(player.id)}
                          isSelected={selectedDockPlayer?.id === player.id}
                          isDenseFiveCol={isDenseFiveCol}
                          onSelect={handleSelectPitchPlayer}
                        />
                      ))}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Collapsible Bench (교체명단) & Managers (감독) directly beneath Pitch */}
          <div className="overflow-hidden rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF]">
            <button
              type="button"
              onClick={() => setIsBenchOpen((prev) => !prev)}
              className="flex w-full items-center justify-between bg-[#EFF4F2] px-4 py-3 text-left transition hover:bg-[#E3F5EC]/60"
            >
              <div className="flex items-center gap-2">
                <Users className="h-4 w-4 text-[#00985F]" />
                <span
                  data-testid="bench-section-title"
                  className="text-[14px] font-black text-[#0F172A]"
                >
                  교체명단 ({benchPlayers.length}명)
                </span>
              </div>
              <div className="flex items-center gap-1 text-[12px] font-bold text-[#475569]">
                <span>{isBenchOpen ? "접기" : "펼치기"}</span>
                {isBenchOpen ? (
                  <ChevronUp className="h-4 w-4" />
                ) : (
                  <ChevronDown className="h-4 w-4" />
                )}
              </div>
            </button>

            {isBenchOpen && (
              <div className="border-t border-[#D5DDE5]">
                {benchPlayers.length === 0 ? (
                  <div className="px-4 py-4 text-center text-[13px] font-semibold text-[#475569]">
                    {isUpcoming
                      ? "라인업 공개 시 교체 명단이 표시됩니다."
                      : "제공된 교체 명단이 없습니다."}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2 gap-1 p-2.5">
                    {benchPlayers.map((sub) => (
                      <BenchPlayerRow
                        key={`${sub.id}-${sub.position}`}
                        sub={sub}
                        teamColor={activeTeamColor}
                        holdingQty={holdings[sub.id]?.quantity ?? 0}
                        status={
                          teamStatusById[sub.id] ??
                          resolvePlayerMatchStatus({
                            player: sub,
                            match: syncedMatch,
                            providerPlayerEvents: providerEventsByPlayer?.[sub.id],
                            teamSide: selectedSide,
                          })
                        }
                        isUpcoming={isUpcoming}
                        priceSource={otherFixturePriceById.get(sub.id)}
                        isSelected={selectedDockPlayer?.id === sub.id}
                        onSelect={handleSelectBenchPlayer}
                      />
                    ))}
                  </div>
                )}

                {/* Non-tradable Team Managers Row (감독) */}
                <div
                  data-testid="bench-managers-section"
                  className="border-t border-[#D5DDE5] bg-[#F6F8F7] px-3.5 py-3"
                >
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-[12px] font-black text-[#0F172A]">
                      감독
                    </span>
                    <span className="text-[12px] font-bold text-[#475569]">
                      양 팀 사령탑 (비거래)
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {[
                      {
                        side: "HOME",
                        teamName: syncedMatch.homeTeam.name,
                        shortName: syncedMatch.homeTeam.shortName,
                        color: resolvedTeamColors.homeColor,
                        managerName: homeManager ?? "감독 정보 미제공",
                        isMissing: !homeManager,
                      },
                      {
                        side: "AWAY",
                        teamName: syncedMatch.awayTeam.name,
                        shortName: syncedMatch.awayTeam.shortName,
                        color: resolvedTeamColors.awayColor,
                        managerName: awayManager ?? "감독 정보 미제공",
                        isMissing: !awayManager,
                      },
                    ].map((mgr) => (
                      <div
                        key={mgr.side}
                        data-testid={`manager-card-${mgr.side.toLowerCase()}`}
                        className="flex items-center gap-2.5 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3 py-2 select-none"
                      >
                        <div
                          className="relative inline-flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full border border-[#D5DDE5] bg-[#EFF4F2]"
                          aria-label={`${mgr.managerName} 감독`}
                        >
                          <svg
                            viewBox="0 0 64 64"
                            width={32}
                            height={32}
                            className="block h-full w-full"
                            role="img"
                            aria-hidden="true"
                          >
                            <circle
                              cx="32"
                              cy="22"
                              r="9"
                              fill={mgr.color}
                              opacity="0.9"
                            />
                            <path
                              d="M16 53 C16 40 22 34 32 34 C42 34 48 40 48 53 Z"
                              fill={mgr.color}
                              opacity="0.88"
                            />
                            <path
                              d="M27 34 L32 45 L37 34"
                              fill="#FFFFFF"
                              opacity="0.9"
                            />
                          </svg>
                        </div>
                        <div className="min-w-0 flex-1">
                          <p
                            className={`truncate text-[13px] font-black ${
                              mgr.isMissing ? "text-[#475569]" : "text-[#0F172A]"
                            }`}
                          >
                            {mgr.managerName}
                          </p>
                          <p className="truncate text-[12px] font-bold text-[#475569]">
                            {mgr.teamName} ({mgr.shortName})
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Right Column (Desktop lg+ only; hidden below 2xl when global dock is open to prevent duplicate panels) */}
        {showInlineDock && (
          <FormationDockPanel
            selectedPlayer={selectedDockPlayer}
            resolvedStorePlayerId={dockStoreId}
            matchCtx={matchCtx}
            startingPlayers={startingPlayers}
            holdings={holdings}
            teamStatusById={teamStatusById}
            teamColor={activeTeamColor}
            matchStatus={clock.status}
            otherFixturePriceById={otherFixturePriceById}
            isUpcoming={isUpcoming}
            activeTab={dockTab}
            onChangeTab={setDockTab}
            onSelectFromList={handleSelectFromLineupList}
            onOpenAuthModal={onOpenAuthModal}
          />
        )}
      </div>
    </div>
  );
}
