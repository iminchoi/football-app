import { Suspense } from "react";
import { connection } from "next/server";
import HomeClient from "@/components/HomeClient";
import HomeLoadingScreen from "@/components/HomeLoadingScreen";
import HomePreview from "@/components/HomePreview";
import {
  getKstTodayStr,
  loadMatchesForDate,
} from "@/lib/matches/loadMatchesForDate";
import type { TodayMatchesSeed } from "@/store/slices/types";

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
    const payload = await loadMatchesForDate(getKstTodayStr());
    return {
      date: payload.date,
      source: payload.source,
      message: payload.message,
      matches: payload.matches,
    };
  } catch {
    // The client requests the list itself when the server load fails.
    return null;
  }
}
