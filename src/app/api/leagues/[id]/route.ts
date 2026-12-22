import { NextRequest, NextResponse } from "next/server";
import { getAuthRequestContext } from "../../../../lib/supabase/server.ts";
import { getDefaultLeagueRepository } from "../../../../lib/repositories/leagueRepository.ts";
import { handleLeagueDetailGet } from "../../../../lib/leagues/leagueApiService.ts";
import { getDefaultLeagueValuationService } from "../../../../lib/leagues/leagueValuationService.ts";

/** Responses depend on the signed-in viewer, so no browser or shared cache may store them. */
const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);
  const requestedUserId =
    searchParams.get("userId") ??
    request.headers.get("x-user-id") ??
    undefined;

  try {
    const auth = await getAuthRequestContext();
    const repo = getDefaultLeagueRepository();

    const result = await handleLeagueDetailGet({
      auth,
      repo,
      leagueId: id,
      requestedUserId,
      valuator: getDefaultLeagueValuationService(),
    });

    return NextResponse.json(result.body, {
      status: result.status,
      headers: { ...result.headers, ...NO_STORE_HEADERS },
    });
  } catch (err: unknown) {
    console.error("[GET /api/leagues/[id]]", err);
    return NextResponse.json(
      { success: false, message: "리그 상세 조회 중 오류가 발생했습니다." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
