import { NextRequest, NextResponse } from "next/server";
import { handlePlayerSeasonStatsRequest } from "../../../../../lib/playerSeasonStatsService.ts";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

/** Public: the stored season totals and radar of one player; `?leagueId=<canonical id>` is optional. */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const result = await handlePlayerSeasonStatsRequest(
      id,
      request.nextUrl.searchParams.get("leagueId")
    );
    return NextResponse.json(result.body, {
      status: result.status,
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    console.error("[GET /api/players/[id]/season-stats]", err);
    return NextResponse.json(
      { success: false, message: "시즌 기록을 불러오지 못했습니다." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
