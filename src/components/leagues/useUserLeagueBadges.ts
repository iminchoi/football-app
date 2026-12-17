"use client";

import { useEffect, useState } from "react";
import type { UserBadgeItem } from "@/lib/leagues";

interface BadgeState {
  userId: string;
  badges: UserBadgeItem[];
}

/**
 * Top-3 league badges of `userId` from `GET /api/leagues/badges`. Returns an
 * empty list while signed out and never exposes another account's badges: a
 * user switch aborts the in-flight request, and results are keyed by user.
 * Failures resolve to an empty list (badges are decorative).
 */
export function useUserLeagueBadges(
  userId: string | null | undefined
): UserBadgeItem[] {
  const [state, setState] = useState<BadgeState | null>(null);

  useEffect(() => {
    if (!userId) {
      setState(null);
      return;
    }
    const controller = new AbortController();
    const qs = new URLSearchParams({ userId });
    void fetch(`/api/leagues/badges?${qs.toString()}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as {
          success?: boolean;
          badges?: UserBadgeItem[];
        } | null;
        if (controller.signal.aborted) return;
        setState({
          userId,
          badges:
            res.ok && data?.success && Array.isArray(data.badges)
              ? data.badges
              : [],
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ userId, badges: [] });
      });
    return () => controller.abort();
  }, [userId]);

  return userId && state?.userId === userId ? state.badges : [];
}
