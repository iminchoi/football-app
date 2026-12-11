import { NextRequest, NextResponse } from "next/server";
import {
  extractRequestedUserId,
  getAuthRequestContext,
} from "../../../../lib/supabase/server.ts";
import { getDefaultSquadFeedRepository } from "../../../../lib/repositories/squadFeedRepository.ts";
import { handleSquadPostDelete } from "../../../../lib/auth/apiAuthService.ts";
import { parseEntityIdParam } from "../../../../lib/validation/apiSchemas.ts";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ postId: string }> }
) {
  const { postId } = await context.params;
  const parsedId = parseEntityIdParam(postId, "postId");
  if (!parsedId.ok) {
    return NextResponse.json(
      {
        success: false,
        code: parsedId.code,
        message: parsedId.message,
        fieldErrors: parsedId.fieldErrors,
      },
      { status: 400 }
    );
  }
  try {
    const repo = getDefaultSquadFeedRepository();
    const post = await repo.getPostById(parsedId.data);
    if (!post) {
      return NextResponse.json(
        {
          success: false,
          code: "NOT_FOUND",
          message: "스쿼드 피드를 찾을 수 없습니다.",
        },
        { status: 404 }
      );
    }
    return NextResponse.json({
      success: true,
      source: repo.kind,
      post,
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "스쿼드 피드 조회 중 오류가 발생했습니다.";
    return NextResponse.json({ success: false, message }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ postId: string }> }
) {
  const { postId } = await context.params;

  try {
    const auth = await getAuthRequestContext();
    const requestedUserId = await extractRequestedUserId(request);
    const repo = getDefaultSquadFeedRepository();

    const result = await handleSquadPostDelete({
      auth,
      repo,
      postId,
      requestedUserId,
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err: unknown) {
    const message =
      err instanceof Error
        ? err.message
        : "스쿼드 피드 삭제 중 오류가 발생했습니다.";
    return NextResponse.json({ success: false, message }, { status: 500 });
  }
}
