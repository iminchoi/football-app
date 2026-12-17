import { NextRequest, NextResponse } from "next/server";
import { getAuthRequestContext } from "../../../../lib/supabase/server.ts";
import { getDefaultLeagueRepository } from "../../../../lib/repositories/leagueRepository.ts";
import { handleUserBadgesGet } from "../../../../lib/leagues/leagueApiService.ts";

/** The signed-in user's top-3 league badges (401 without a session). */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const requestedUserId =
    searchParams.get("userId") ?? request.headers.get("x-user-id") ?? undefined;

  try {
    const auth = await getAuthRequestContext();
    const result = await handleUserBadgesGet({
      auth,
      repo: getDefaultLeagueRepository(),
      requestedUserId,
    });
    return NextResponse.json(result.body, {
      status: result.status,
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return NextResponse.json(
      { success: false, message: "배지 목록을 불러오는 중 오류가 발생했습니다." },
      { status: 500 }
    );
  }
}
