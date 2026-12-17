import { NextRequest, NextResponse } from "next/server";
import { getAuthRequestContext } from "../../../lib/supabase/server.ts";
import { getDefaultLeagueRepository } from "../../../lib/repositories/leagueRepository.ts";
import {
  handleLeaguesGet,
  handleLeaguesPost,
} from "../../../lib/leagues/leagueApiService.ts";

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const mine = searchParams.get("mine");
  const requestedUserId =
    searchParams.get("userId") ??
    request.headers.get("x-user-id") ??
    undefined;
  const rawLimit = searchParams.get("limit");

  try {
    const auth = await getAuthRequestContext();
    const repo = getDefaultLeagueRepository();

    const result = await handleLeaguesGet({
      auth,
      repo,
      mine,
      requestedUserId,
      limit: rawLimit,
    });

    return NextResponse.json(result.body, {
      status: result.status,
      ...(result.headers ? { headers: result.headers } : {}),
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "리그 목록 조회 중 오류가 발생했습니다.";
    return NextResponse.json({ success: false, message }, { status: 500 });
  }
}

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
    const result = await handleLeaguesPost({ auth, repo, body });

    return NextResponse.json(result.body, {
      status: result.status,
      ...(result.headers ? { headers: result.headers } : {}),
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "리그 생성 중 서버 오류가 발생했습니다.";
    return NextResponse.json({ success: false, message }, { status: 500 });
  }
}
