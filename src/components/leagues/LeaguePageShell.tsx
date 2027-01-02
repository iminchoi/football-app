"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { ArrowLeft, LogIn, User } from "lucide-react";
import { useTradeStore } from "@/store/useTradeStore";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import AuthModal from "@/components/AuthModal";

interface LeagueShellAuthContextValue {
  openAuthModal: (notice?: string | null) => void;
}

const LeagueShellAuthContext = createContext<LeagueShellAuthContextValue>({
  openAuthModal: () => {},
});

/** Access the shared `AuthModal` trigger rendered by `LeaguePageShell`. */
export function useLeagueShellAuth(): LeagueShellAuthContextValue {
  return useContext(LeagueShellAuthContext);
}

interface LeaguePageShellProps {
  /** Same-origin return path forwarded to `AuthModal` for OAuth/email confirmation. */
  redirectPath: string;
  children: ReactNode;
}

/**
 * Shared light-theme page frame for `/leagues`, `/leagues/[id]`, and
 * `/leagues/join/[code]`. Syncs Supabase/demo auth, hydrates portfolio and
 * joined leagues, and exposes a single `AuthModal` bound to `redirectPath`.
 */
export default function LeaguePageShell({
  redirectPath,
  children,
}: LeaguePageShellProps) {
  const user = useTradeStore((s) => s.user);
  const syncAuthSessionFromServer = useTradeStore(
    (s) => s.syncAuthSessionFromServer
  );
  const hydratePortfolioFromServer = useTradeStore(
    (s) => s.hydratePortfolioFromServer
  );
  const hydrateMyLeaguesFromServer = useTradeStore(
    (s) => s.hydrateMyLeaguesFromServer
  );

  const [mounted, setMounted] = useState(false);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const openAuthModal = useCallback((notice?: string | null) => {
    setAuthNotice(notice ?? null);
    setIsAuthModalOpen(true);
  }, []);

  useEffect(() => {
    setMounted(true);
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
        })
      : null;

    return () => {
      authSubscription?.data.subscription.unsubscribe();
    };
  }, [syncAuthSessionFromServer]);

  useEffect(() => {
    // Supabase sessions hydrate inside `syncAuthSessionFromServer` right after `/api/auth/me`.
    if (!mounted || !user?.id || user.authProvider === "supabase") return;
    void hydratePortfolioFromServer();
    void hydrateMyLeaguesFromServer();
  }, [
    mounted,
    user?.id,
    user?.authProvider,
    hydratePortfolioFromServer,
    hydrateMyLeaguesFromServer,
  ]);

  const contextValue = useMemo(
    () => ({ openAuthModal }),
    [openAuthModal]
  );

  return (
    <LeagueShellAuthContext.Provider value={contextValue}>
      <div className="min-h-screen bg-[#F6F8F7] text-[#0F172A]">
        <header className="sticky top-0 z-30 h-16 border-b border-[#D5DDE5] bg-[#FFFFFF]">
          <div className="mx-auto flex h-full w-full max-w-[1040px] items-center justify-between gap-2 px-3 sm:px-5">
            <div className="flex min-w-0 items-center gap-2 sm:gap-3">
              <Link
                href="/"
                className="flex shrink-0 items-center gap-2 whitespace-nowrap"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#00985F] text-[13px] font-black tracking-tight text-white">
                  PT
                </span>
                <span className="text-[15px] font-black tracking-[-0.03em] text-[#0F172A]">
                  PitchTrade
                </span>
              </Link>
              <Link
                href="/"
                className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-[#D5DDE5] bg-[#EFF4F2] px-2.5 text-[12px] font-extrabold text-[#475569] transition hover:border-[#00985F] hover:bg-[#ECFDF5] hover:text-[#007A4D]"
              >
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>홈으로</span>
              </Link>
            </div>

            {mounted && user ? (
              <button
                type="button"
                onClick={() => openAuthModal(null)}
                className="inline-flex h-9 max-w-[160px] shrink-0 items-center gap-1.5 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-3 text-[12px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#F6F8F7]"
              >
                <User className="h-3.5 w-3.5 shrink-0 text-[#00985F]" aria-hidden="true" />
                <span className="truncate">{user.name}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => openAuthModal(null)}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-[#00985F] px-3.5 text-[12px] font-extrabold text-white transition hover:bg-[#007A4D] active:scale-[0.98]"
              >
                <LogIn className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>로그인</span>
              </button>
            )}
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1040px] px-3 py-5 sm:px-5 sm:py-7">
          {children}
        </main>

        <AuthModal
          isOpen={isAuthModalOpen}
          onClose={() => {
            setIsAuthModalOpen(false);
            setAuthNotice(null);
          }}
          noticeMessage={authNotice}
          redirectPath={redirectPath}
        />
      </div>
    </LeagueShellAuthContext.Provider>
  );
}
