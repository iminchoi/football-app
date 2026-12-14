import { Suspense } from "react";
import { after, connection } from "next/server";
import HomeClient from "@/components/HomeClient";
import HomeLoadingScreen from "@/components/HomeLoadingScreen";
import HomePreview from "@/components/HomePreview";
import {
  getKstTodayStr,
  loadMatchesForDate,
} from "@/lib/matches/loadMatchesForDate";
import type { TodayMatchesSeed } from "@/store/slices/types";

/**
 * The first screen accepts a today list that expired up to this long ago rather
 * than wait 1-3s for API-Football; the server refreshes it in the background and
 * the client requests the fresh list right after mounting.
 */
const SEED_STALE_WHILE_REVALIDATE_MS = 60 * 60_000;

/**
 * Home page. Today's match list (KST) is loaded on the server, drawn as a
 * read-only preview, and handed to the client store, so the list shows as soon
 * as the HTML arrives and the app needs no `/api/matches` round trip. The
 * loading screen streams first; the list follows once the provider answers.
 */
export default function HomePage() {
  return (
    <Suspense fallback={<HomeLoadingScreen />}>
      <HomeWithTodayMatches />
    </Suspense>
  );
}

async function HomeWithTodayMatches() {
  // Render per request: the list is live data, never a build-time snapshot.
  await connection();
  const seed = await loadTodayMatchesSeed();
  return (
    <HomeClient
      todayMatchesSeed={seed}
      preview={seed ? <HomePreview seed={seed} /> : <HomeLoadingScreen />}
    />
  );
}

async function loadTodayMatchesSeed(): Promise<TodayMatchesSeed | null> {
  try {
    const payload = await loadMatchesForDate(getKstTodayStr(), {
      staleWhileRevalidateMs: SEED_STALE_WHILE_REVALIDATE_MS,
      waitUntil: after,
    });
    return {
      date: payload.date,
      source: payload.source,
      message: payload.message,
      matches: payload.matches,
      ...(payload.revalidating ? { revalidating: true } : {}),
    };
  } catch {
    // The client requests the list itself when the server load fails.
    return null;
  }
}
