import { NextRequest, NextResponse } from "next/server";
import { getAuthRequestContext } from "../../../lib/supabase/server.ts";
import { getDefaultSquadFeedRepository } from "../../../lib/repositories/squadFeedRepository.ts";
import { handleSquadPostCreate } from "../../../lib/auth/apiAuthService.ts";
import { parseSquadFeedGetQuery } from "../../../lib/validation/apiSchemas.ts";

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const parsedQuery = parseSquadFeedGetQuery({
    authorId: searchParams.get("authorId"),
    limit: searchParams.get("limit"),
  });
  if (!parsedQuery.ok) {
    return NextResponse.json(
      {
        success: false,
        code: parsedQuery.code,
        message: parsedQuery.message,
        fieldErrors: parsedQuery.fieldErrors,
      },
      { status: 400 }
    );
  }

  try {
    const repo = getDefaultSquadFeedRepository();
    const posts = await repo.listPosts({
      authorId: parsedQuery.data.authorId,
      limit: parsedQuery.data.limit,
    });
    return NextResponse.json({
      success: true,
      source: repo.kind,
      posts,
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "스쿼드 피드 목록 조회 중 오류가 발생했습니다.";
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

    const repo = getDefaultSquadFeedRepository();

    const result = await handleSquadPostCreate({
      auth,
      repo,
      body,
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "스쿼드 피드 발행 중 오류가 발생했습니다.";
    return NextResponse.json({ success: false, message }, { status: 500 });
  }
}
