"use client";

import { useEffect } from "react";
import { useTradeStore } from "@/store/useTradeStore";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

/**
 * Keeps browser auth state synced with `/api/auth/me` and Supabase auth events,
 * and hydrates portfolio/leagues for non-Supabase accounts (Supabase sessions
 * hydrate inside `syncAuthSessionFromServer`).
 */
export function useAuthSessionSync(mounted: boolean): void {
  const userId = useTradeStore((s) => s.user?.id);
  const authProvider = useTradeStore((s) => s.user?.authProvider);
  const syncAuthSessionFromServer = useTradeStore(
    (s) => s.syncAuthSessionFromServer
  );
  const hydratePortfolioFromServer = useTradeStore(
    (s) => s.hydratePortfolioFromServer
  );
  const hydrateMyLeaguesFromServer = useTradeStore(
    (s) => s.hydrateMyLeaguesFromServer
  );

  useEffect(() => {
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
      authSubscription?.unsubscribe();
    };
  }, [syncAuthSessionFromServer]);

  useEffect(() => {
    if (!mounted || !userId || authProvider === "supabase") return;
    void hydratePortfolioFromServer();
    void hydrateMyLeaguesFromServer();
  }, [
    mounted,
    userId,
    authProvider,
    hydratePortfolioFromServer,
    hydrateMyLeaguesFromServer,
  ]);
}
