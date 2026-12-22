import { NextRequest, NextResponse } from "next/server";
import {
  extractRequestedUserId,
  getAuthRequestContext,
} from "../../../../../../lib/supabase/server.ts";
import { getDefaultSquadFeedRepository } from "../../../../../../lib/repositories/squadFeedRepository.ts";
import { handleSquadCommentDelete } from "../../../../../../lib/auth/apiAuthService.ts";

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ postId: string; commentId: string }> }
) {
  const { postId, commentId } = await context.params;

  try {
    const auth = await getAuthRequestContext();
    const requestedUserId = await extractRequestedUserId(request);
    const repo = getDefaultSquadFeedRepository();

    const result = await handleSquadCommentDelete({
      auth,
      repo,
      postId,
      commentId,
      requestedUserId,
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err: unknown) {
    console.error("[DELETE /api/squad-feed/[postId]/comments/[commentId]]", err);
    return NextResponse.json(
      { success: false, message: "코멘트 삭제 중 오류가 발생했습니다." },
      { status: 500 }
    );
  }
}
