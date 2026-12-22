import { NextRequest, NextResponse } from "next/server";
import { getAuthRequestContext } from "../../../../../lib/supabase/server.ts";
import { getDefaultSquadFeedRepository } from "../../../../../lib/repositories/squadFeedRepository.ts";
import { handleSquadCommentCreate } from "../../../../../lib/auth/apiAuthService.ts";

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ postId: string }> }
) {
  const { postId } = await context.params;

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

    const repo = getDefaultSquadFeedRepository();

    const result = await handleSquadCommentCreate({
      auth,
      repo,
      postId,
      body,
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err: unknown) {
    console.error("[POST /api/squad-feed/[postId]/comments]", err);
    return NextResponse.json(
      { success: false, message: "코멘트 등록 중 오류가 발생했습니다." },
      { status: 500 }
    );
  }
}
