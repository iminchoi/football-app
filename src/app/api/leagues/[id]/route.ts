import { NextRequest, NextResponse } from "next/server";
import { getAuthRequestContext } from "../../../../lib/supabase/server.ts";
import { getDefaultLeagueRepository } from "../../../../lib/repositories/leagueRepository.ts";
import { handleLeagueDetailGet } from "../../../../lib/leagues/leagueApiService.ts";
import { getDefaultLeagueValuationService } from "../../../../lib/leagues/leagueValuationService.ts";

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
      ...(result.headers ? { headers: result.headers } : {}),
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "리그 상세 조회 중 오류가 발생했습니다.";
    return NextResponse.json({ success: false, message }, { status: 500 });
  }
}
