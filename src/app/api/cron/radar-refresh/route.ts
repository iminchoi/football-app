import { NextRequest, NextResponse } from "next/server";
import { handleRadarRefreshCronRequest } from "../../../../lib/radarRefreshService.ts";

/** Seconds. A refresh makes dozens of sequential provider calls (first Premier League load: 38 in 16 s). */
export const maxDuration = 300;

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

/**
 * Scheduled job (`scripts/supabaseCron.sql`, hourly): refreshes season statistics of one due league,
 * most overdue first, or of `?league=<API-Football id>`. Requires
 * `Authorization: Bearer <CRON_SECRET>`.
 */
export async function GET(request: NextRequest) {
  try {
    const result = await handleRadarRefreshCronRequest({
      authorizationHeader: request.headers.get("authorization"),
      cronSecret: process.env.CRON_SECRET,
      leagueParam: request.nextUrl.searchParams.get("league"),
    });
    return NextResponse.json(result.body, {
      status: result.status,
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    console.error("[GET /api/cron/radar-refresh]", err);
    return NextResponse.json(
      { success: false, message: "시즌 기록 갱신 중 오류가 발생했습니다." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
