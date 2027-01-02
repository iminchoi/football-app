import { NextRequest, NextResponse } from "next/server";
import { storeKickoffRates } from "../../../../lib/kickoffRatesService.ts";
import { getDefaultLeagueValuationService } from "../../../../lib/leagues/leagueValuationService.ts";
import { createPendingMatchRefresher } from "../../../../lib/leagues/pendingMatchRefresh.ts";
import { ApiFootballProvider } from "../../../../lib/providers/ApiFootballProvider.ts";
import { getDefaultFixtureCacheRepository } from "../../../../lib/repositories/fixtureCacheRepository.ts";
import { getDefaultFollowRepository } from "../../../../lib/repositories/followRepository.ts";
import { getDefaultLeagueRepository } from "../../../../lib/repositories/leagueRepository.ts";
import { getDefaultNotificationRepository } from "../../../../lib/repositories/notificationRepository.ts";
import { getDefaultPushSubscriptionRepository } from "../../../../lib/repositories/pushSubscriptionRepository.ts";
import { handleKickoffCronRequest } from "../../../../lib/push/pushApiService.ts";
import { runKickoffNotificationDispatch } from "../../../../lib/push/kickoffNotificationService.ts";
import { getWebPushConfig } from "../../../../lib/push/webPushService.ts";

/** Seconds. League finalization and the kickoff rates can wait for several API-Football calls of up to 8 seconds each. */
export const maxDuration = 120;

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

/**
 * Scheduled job (`scripts/supabaseCron.sql`): kickoff reminders, league finalization
 * (leagues past `ends_at`), and, with an API-Football key, the kickoff rates and
 * requests for matches that a league waits for. Each job is isolated so one failing never
 * skips the others. Requires `Authorization: Bearer <CRON_SECRET>`; the clock is always the
 * server's.
 */
async function handle(request: NextRequest) {
  try {
    const result = await handleKickoffCronRequest({
      authorizationHeader: request.headers.get("authorization"),
      cronSecret: process.env.CRON_SECRET,
      run: () =>
        runKickoffNotificationDispatch({
          fixtureCache: getDefaultFixtureCacheRepository(),
          follows: getDefaultFollowRepository(),
          notifications: getDefaultNotificationRepository(),
          pushSubscriptions: getDefaultPushSubscriptionRepository(),
          webPushConfig: getWebPushConfig(),
        }),
      finalizeLeagues: () =>
        getDefaultLeagueRepository().finalizeDueLeagues(
          getDefaultLeagueValuationService(),
          undefined,
          ApiFootballProvider.isConfigured() ? createPendingMatchRefresher() : undefined
        ),
      storeKickoffRates: ApiFootballProvider.isConfigured()
        ? () => storeKickoffRates()
        : undefined,
    });
    return NextResponse.json(result.body, {
      status: result.status,
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    console.error("[/api/cron/kickoff-notifications]", err);
    return NextResponse.json(
      { success: false, message: "킥오프 알림 작업 중 오류가 발생했습니다." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function GET(request: NextRequest) {
  return handle(request);
}

export async function POST(request: NextRequest) {
  return handle(request);
}
