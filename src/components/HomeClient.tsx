"use client";

import React, { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTradeStore } from "@/store/useTradeStore";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { hasLiveApiMatch } from "@/lib/matchSync";
import { ActiveMatchContext, Player, TradeType } from "@/types";
import type { TodayMatchesSeed } from "@/store/slices/types";
import TopAssetHeader from "@/components/TopAssetHeader";
import BottomTabBar from "@/components/BottomTabBar";
import MatchesTabView from "@/components/matches/MatchesTabView";
import PortfolioTabView from "@/components/portfolio/PortfolioTabView";
import MarketChartTabView from "@/components/market/MarketChartTabView";
import SquadFeedTabView from "@/components/squad/SquadFeedTabView";
import TradeBottomSheet from "@/components/TradeBottomSheet";
import RightTradeDockPanel from "@/components/RightTradeDockPanel";
import RightQuickRail from "@/components/RightQuickRail";
import AuthModal from "@/components/AuthModal";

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
  const hydrateSquadFeedsFromServer = useTradeStore(
    (state) => state.hydrateSquadFeedsFromServer
  );
  const syncAuthSessionFromServer = useTradeStore(
    (state) => state.syncAuthSessionFromServer
  );

  const [mounted, setMounted] = useState(false);
  const [isDesktopViewport, setIsDesktopViewport] = useState<boolean>(true);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");

  // Selected player for Right Docked Trading Panel (PC lg:) & Bottom Sheet (Mobile < lg)
  const [selectedPlayerId, setSelectedPlayerId] = useState<string | null>(null);
  const [modalTradeType, setModalTradeType] = useState<TradeType>("BUY");
  // Fixture the trade sheet was opened from (selectPlayer stores the pricing fixture instead).
  const [viewedMatchContext, setViewedMatchContext] =
    useState<ActiveMatchContext | null>(null);
  const [recentPlayerIds, setRecentPlayerIds] = useState<string[]>([]);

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
          if (
            event === "SIGNED_IN" ||
            event === "SIGNED_OUT" ||
            event === "TOKEN_REFRESHED" ||
            event === "USER_UPDATED"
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
  }, [mounted, user?.id, hydratePortfolioFromServer]);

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
      matchContext?: ActiveMatchContext | null
    ) => {
      const resolvedPlayerId = selectPlayer(player, matchContext ?? null);
      setSelectedPlayerId(resolvedPlayerId);
      setViewedMatchContext(matchContext ?? null);
      setModalTradeType(type);
      handleTrackRecentPlayer(resolvedPlayerId);
    },
    [selectPlayer, handleTrackRecentPlayer]
  );

  const handleCloseTradeSheet = useCallback(() => {
    setSelectedPlayerId(null);
    setViewedMatchContext(null);
  }, []);

  const handleOpenAuthModal = useCallback(() => {
    setIsAuthModalOpen(true);
  }, []);

  const handleCloseAuthModal = useCallback(() => {
    setIsAuthModalOpen(false);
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
          />
        </div>
      )}

      {/* 4. Auth Login / Signup Modal */}
      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={handleCloseAuthModal}
      />

      {/* 5. Mobile (< lg) Fixed Bottom Navigation Bar */}
      <BottomTabBar />
    </div>
  );
}
