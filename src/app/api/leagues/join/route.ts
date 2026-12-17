import { NextRequest, NextResponse } from "next/server";
import { getAuthRequestContext } from "../../../../lib/supabase/server.ts";
import { getDefaultLeagueRepository } from "../../../../lib/repositories/leagueRepository.ts";
import { handleLeagueJoinPost } from "../../../../lib/leagues/leagueApiService.ts";

export async function POST(request: NextRequest) {
  try {
    const auth = await getAuthRequestContext();
    if (auth.authConfigured && !auth.sessionUser) {
      return NextResponse.json(
        {
          success: false,
          code: "AUTH_REQUIRED",
          message: "로그인이 필요한 서비스입니다.",
        },
        { status: 401 }
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        {
          success: false,
          code: "INVALID_INPUT",
          message: "유효하지 않은 JSON 요청 본문입니다.",
        },
        { status: 400 }
      );
    }

    const repo = getDefaultLeagueRepository();
    const result = await handleLeagueJoinPost({ auth, repo, body });

    return NextResponse.json(result.body, {
      status: result.status,
      ...(result.headers ? { headers: result.headers } : {}),
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "리그 참여 처리 중 서버 오류가 발생했습니다.";
    return NextResponse.json({ success: false, message }, { status: 500 });
  }
}
