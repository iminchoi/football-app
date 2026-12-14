import { Suspense } from "react";
import { connection } from "next/server";
import HomeClient from "@/components/HomeClient";
import HomeLoadingScreen from "@/components/HomeLoadingScreen";
import {
  getKstTodayStr,
  loadMatchesForDate,
} from "@/lib/matches/loadMatchesForDate";
import type { TodayMatchesSeed } from "@/store/slices/types";

/**
 * Home page. Today's match list (KST) is loaded on the server and handed to the
 * client store, so the first screen needs no `/api/matches` round trip. The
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
  return <HomeClient todayMatchesSeed={await loadTodayMatchesSeed()} />;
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
