"use client";

import React, { useCallback, useEffect, useState, type ReactNode } from "react";
import { AlertCircle, CheckCircle2, X } from "lucide-react";
import { useTradeStore } from "@/store/useTradeStore";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import {
  resolveAuthErrorMessage,
  resolveAuthNoticeMessage,
} from "@/lib/supabase/authHelpers";
import { hasLiveApiMatch } from "@/lib/matchSync";
import { ActiveMatchContext, Player, TradeType } from "@/types";
import type { TodayMatchesSeed } from "@/store/slices/types";
import TopAssetHeader from "@/components/TopAssetHeader";
import ActiveLeagueWalletBar from "@/components/leagues/ActiveLeagueWalletBar";
import BottomTabBar from "@/components/BottomTabBar";
import MatchesTabView from "@/components/matches/MatchesTabView";
import PortfolioTabView from "@/components/portfolio/PortfolioTabView";
import MarketChartTabView from "@/components/market/MarketChartTabView";
import SquadFeedTabView from "@/components/squad/SquadFeedTabView";
import TradeBottomSheet from "@/components/TradeBottomSheet";
import type { HistoricalMatchView } from "@/lib/historicalMatchPricing";
import RightTradeDockPanel from "@/components/RightTradeDockPanel";
import RightQuickRail from "@/components/RightQuickRail";
import AuthModal from "@/components/AuthModal";
import {
  LOGIN_REQUEST_EVENT,
  type LoginRequestDetail,
} from "@/lib/auth/loginRequest";

/** Query keys the auth callback uses to report a whitelisted feedback code. */
const AUTH_NOTICE_PARAM = "authNotice";
const AUTH_ERROR_PARAM = "authError";

interface AuthFeedbackBanner {
  tone: "notice" | "error";
  message: string;
}

/** How often the client re-requests today's matches while a real match is live. */
const LIVE_SCORE_REFRESH_MS = 60_000;

interface HomeClientProps {
  /** Today's list loaded on the server; null when the server load failed. */
  todayMatchesSeed: TodayMatchesSeed | null;
  /** Server-drawn first screen, shown until the app mounts in the browser. */
  preview: ReactNode;
}

export default function HomeClient({
  todayMatchesSeed,
  preview,
}: HomeClientProps) {
  const activeTab = useTradeStore((state) => state.activeTab);
  const user = useTradeStore((state) => state.user);
  const selectPlayer = useTradeStore((state) => state.selectPlayer);
  const fetchTodayMatches = useTradeStore((state) => state.fetchTodayMatches);
  const seedTodayMatches = useTradeStore((state) => state.seedTodayMatches);
  const hydratePortfolioFromServer = useTradeStore(
    (state) => state.hydratePortfolioFromServer
  );
  const hydrateMyLeaguesFromServer = useTradeStore(
    (state) => state.hydrateMyLeaguesFromServer
  );
  const hydrateSquadFeedsFromServer = useTradeStore(
    (state) => state.hydrateSquadFeedsFromServer
  );
  const syncAuthSessionFromServer = useTradeStore(
    (state) => state.syncAuthSessionFromServer
  );

  const [mounted, setMounted] = useState(false);
  const [isDesktopViewport, setIsDesktopViewport] = useState<boolean>(true);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState<boolean>(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>("");

  // Selected player for Right Docked Trading Panel (PC lg:) & Bottom Sheet (Mobile < lg)
  const [selectedPlayerId, setSelectedPlayerId] = useState<string | null>(null);
  const [modalTradeType, setModalTradeType] = useState<TradeType>("BUY");
  // Fixture the trade sheet was opened from (selectPlayer stores the pricing fixture instead).
  const [viewedMatchContext, setViewedMatchContext] =
    useState<ActiveMatchContext | null>(null);
  // Finished past fixture the trade panel was opened from; display only.
  const [historicalView, setHistoricalView] =
    useState<HistoricalMatchView | null>(null);
  const [recentPlayerIds, setRecentPlayerIds] = useState<string[]>([]);
  const [authFeedback, setAuthFeedback] = useState<AuthFeedbackBanner | null>(
    null
  );

  // Show the auth callback result once, then strip its query keys from the URL
  // so a reload or shared link does not repeat it. Unknown codes are ignored.
  useEffect(() => {
    const url = new URL(window.location.href);
    const noticeCode = url.searchParams.get(AUTH_NOTICE_PARAM);
    const errorCode = url.searchParams.get(AUTH_ERROR_PARAM);
    if (noticeCode === null && errorCode === null) return;

    const errorMessage = resolveAuthErrorMessage(errorCode);
    const noticeMessage = resolveAuthNoticeMessage(noticeCode);
    if (errorMessage) {
      setAuthFeedback({ tone: "error", message: errorMessage });
    } else if (noticeMessage) {
      setAuthFeedback({ tone: "notice", message: noticeMessage });
    }

    url.searchParams.delete(AUTH_NOTICE_PARAM);
    url.searchParams.delete(AUTH_ERROR_PARAM);
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`
    );
  }, []);

  // Refresh scores and clocks while a real match is live. The server caches each
  // date's fixtures (see `CACHE_TTL_MS` in ApiFootballProvider), so polling clients
  // share upstream calls; hidden tabs and days without live matches do not poll.
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const { todayMatches, matches } = useTradeStore.getState();
      if (!hasLiveApiMatch([...todayMatches, ...matches], Date.now())) return;
      void fetchTodayMatches();
    }, LIVE_SCORE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [fetchTodayMatches]);

  useEffect(() => {
    setMounted(true);
    const mq = window.matchMedia("(min-width: 1024px)");
    const updateViewport = () => setIsDesktopViewport(mq.matches);
    updateViewport();
    mq.addEventListener("change", updateViewport);
    if (
      !todayMatchesSeed ||
      !seedTodayMatches(todayMatchesSeed) ||
      // An expired server cache entry: show it now, then load the refreshed list.
      todayMatchesSeed.revalidating
    ) {
      void fetchTodayMatches();
    }
    void hydrateSquadFeedsFromServer();
    void syncAuthSessionFromServer();

    const supabase = getSupabaseBrowserClient();
    const authSubscription = supabase
      ? supabase.auth.onAuthStateChange((event) => {
          if (event === "PASSWORD_RECOVERY") {
            window.location.assign("/auth/reset-password");
            return;
          }
          if (event === "USER_UPDATED") {
            void syncAuthSessionFromServer({ force: true });
            return;
          }
          if (
            event === "SIGNED_IN" ||
            event === "SIGNED_OUT" ||
            event === "TOKEN_REFRESHED"
          ) {
            void syncAuthSessionFromServer();
          }
        }).data.subscription
      : null;

    return () => {
      mq.removeEventListener("change", updateViewport);
      authSubscription?.unsubscribe();
    };
  }, [
    fetchTodayMatches,
    hydrateSquadFeedsFromServer,
    seedTodayMatches,
    syncAuthSessionFromServer,
    todayMatchesSeed,
  ]);

  useEffect(() => {
    if (!mounted || !user?.id) return;
    void hydratePortfolioFromServer();
    void hydrateMyLeaguesFromServer();
  }, [mounted, user?.id, hydratePortfolioFromServer, hydrateMyLeaguesFromServer]);

  const handleTrackRecentPlayer = useCallback((resolvedPlayerId: string) => {
    if (!resolvedPlayerId) return;
    setRecentPlayerIds((prev) =>
      [resolvedPlayerId, ...prev.filter((id) => id !== resolvedPlayerId)].slice(
        0,
        10
      )
    );
  }, []);

  const handleOpenTradeSheet = useCallback(
    (
      player: Player,
      type: TradeType = "BUY",
      matchContext?: ActiveMatchContext | null,
      nextHistoricalView?: HistoricalMatchView | null
    ) => {
      const resolvedPlayerId = selectPlayer(player, matchContext ?? null);
      setSelectedPlayerId(resolvedPlayerId);
      setViewedMatchContext(matchContext ?? null);
      setHistoricalView(nextHistoricalView ?? null);
      setModalTradeType(type);
      handleTrackRecentPlayer(resolvedPlayerId);
    },
    [selectPlayer, handleTrackRecentPlayer]
  );

  const handleCloseTradeSheet = useCallback(() => {
    setSelectedPlayerId(null);
    setViewedMatchContext(null);
    setHistoricalView(null);
  }, []);

  const handleOpenAuthModal = useCallback(() => {
    setAuthNotice(null);
    setIsAuthModalOpen(true);
  }, []);

  const handleCloseAuthModal = useCallback(() => {
    setIsAuthModalOpen(false);
    setAuthNotice(null);
  }, []);

  // Guest actions anywhere (including nested modals) ask for sign-in through `requestLogin`.
  useEffect(() => {
    const handleLoginRequest = (event: Event) => {
      const { message } = (event as CustomEvent<LoginRequestDetail>).detail;
      setAuthNotice(message);
      setIsAuthModalOpen(true);
    };
    window.addEventListener(LOGIN_REQUEST_EVENT, handleLoginRequest);
    return () => window.removeEventListener(LOGIN_REQUEST_EVENT, handleLoginRequest);
  }, []);

  const handleSelectSearchPlayer = useCallback(
    (player: Player) => {
      handleOpenTradeSheet(player, "BUY");
    },
    [handleOpenTradeSheet]
  );

  const handleSelectQuickRailPlayer = useCallback(
    (player: Player, matchContext?: ActiveMatchContext | null) => {
      handleOpenTradeSheet(player, "BUY", matchContext);
    },
    [handleOpenTradeSheet]
  );

  if (!mounted) {
    return preview;
  }

  return (
    <div className="min-h-screen w-full bg-[#F6F8F7] text-[#0F172A]">
      {/* 1. Integrated 1-Line Global Top Header */}
      <TopAssetHeader
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        onSelectSearchPlayer={handleSelectSearchPlayer}
        onOpenAuthModal={handleOpenAuthModal}
      />

      {/* 1b. Non-sticky active league wallet bar (only when a league wallet is active) */}
      <ActiveLeagueWalletBar />

      {authFeedback && (
        <div className="mx-auto w-full max-w-[1440px] px-4 pt-3 2xl:max-w-[1600px]">
          <div
            role={authFeedback.tone === "error" ? "alert" : "status"}
            className={`flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-[13px] font-bold ${
              authFeedback.tone === "error"
                ? "border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]"
                : "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
            }`}
          >
            {authFeedback.tone === "error" ? (
              <AlertCircle className="h-4 w-4 shrink-0" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            )}
            <span className="min-w-0 flex-1">{authFeedback.message}</span>
            <button
              type="button"
              onClick={() => setAuthFeedback(null)}
              aria-label="알림 닫기"
              className="shrink-0 rounded-lg p-1 transition hover:bg-[#FFFFFF]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* 2. Responsive 3-Column Adaptive Workspace (Document Scroll, No Double-Nested Scroll) */}
      <div className="mx-auto flex w-full max-w-[1440px] 2xl:max-w-[1600px]">
        {/* Left/Center Main Content */}
        <main className="min-w-0 flex-1 pb-20 lg:pb-8">
          {activeTab === "MATCHES" && (
            <MatchesTabView
              onSelectPlayerTrade={handleOpenTradeSheet}
              onTrackRecentPlayer={handleTrackRecentPlayer}
              onCloseGlobalTradeDock={handleCloseTradeSheet}
              isGlobalDockOpen={Boolean(selectedPlayerId)}
              onOpenAuthModal={handleOpenAuthModal}
            />
          )}
          {activeTab === "PORTFOLIO" && (
            <PortfolioTabView
              onSelectPlayerTrade={handleOpenTradeSheet}
              onOpenAuthModal={handleOpenAuthModal}
            />
          )}
          {activeTab === "MARKET" && (
            <MarketChartTabView
              searchQuery={searchQuery}
              onSearchQueryChange={setSearchQuery}
              selectedPlayerId={selectedPlayerId}
              onSelectPlayerTrade={handleOpenTradeSheet}
            />
          )}
          {activeTab === "SQUAD" && (
            <SquadFeedTabView
              onSelectPlayerTrade={handleOpenTradeSheet}
              onOpenAuthModal={handleOpenAuthModal}
            />
          )}
        </main>

        {/* PC (lg+) Docked Right Trading Panel */}
        {isDesktopViewport && (
          <RightTradeDockPanel
            playerId={selectedPlayerId}
            tradeType={modalTradeType}
            onChangeTradeType={setModalTradeType}
            onClose={handleCloseTradeSheet}
            onRequireAuth={handleOpenAuthModal}
            historicalView={historicalView}
          />
        )}

        {/* PC (lg+) Rightmost Slim Vertical Quick Rail (w-16) */}
        <RightQuickRail
          recentPlayerIds={recentPlayerIds}
          onSelectPlayer={handleSelectQuickRailPlayer}
          onOpenAuthModal={handleOpenAuthModal}
        />
      </div>

      {/* 3. Mobile (< lg) Trade Bottom Sheet Modal */}
      {!isDesktopViewport && (
        <div className="lg:hidden">
          <TradeBottomSheet
            playerId={selectedPlayerId}
            initialTradeType={modalTradeType}
            onClose={handleCloseTradeSheet}
            onRequireAuth={handleOpenAuthModal}
            viewedMatchContext={viewedMatchContext}
            isAuthModalOpen={isAuthModalOpen}
            historicalView={historicalView}
          />
        </div>
      )}

      {/* 4. Auth Login / Signup Modal */}
      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={handleCloseAuthModal}
        noticeMessage={authNotice}
      />

      {/* 5. Mobile (< lg) Fixed Bottom Navigation Bar */}
      <BottomTabBar />
    </div>
  );
}
