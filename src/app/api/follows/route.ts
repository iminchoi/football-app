import { NextRequest, NextResponse } from "next/server";
import { getAuthRequestContext } from "../../../lib/supabase/server.ts";
import type { AuthRequestContext } from "../../../lib/auth/apiAuthService.ts";
import { getDefaultFollowRepository } from "../../../lib/repositories/followRepository.ts";
import { getDefaultLedgerRepository } from "../../../lib/repositories/ledgerRepository.ts";
import {
  handleFollowsDelete,
  handleFollowsGet,
  handleFollowsPatch,
  handleFollowsPost,
} from "../../../lib/follow/followApiService.ts";

const AUTH_REQUIRED_BODY = {
  success: false,
  code: "AUTH_REQUIRED",
  message: "로그인이 필요한 서비스입니다.",
};

/** Personal account data must never be stored by a browser or shared cache. */
const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

/** Session check that runs before any input parsing so unauthenticated calls always get 401. */
async function loadAuthOrReject(): Promise<
  { auth: AuthRequestContext } | { response: NextResponse }
> {
  const auth = await getAuthRequestContext();
  if (auth.authConfigured && !auth.sessionUser) {
    return {
      response: NextResponse.json(AUTH_REQUIRED_BODY, {
        status: 401,
        headers: NO_STORE_HEADERS,
      }),
    };
  }
  return { auth };
}

async function readJsonBody(
  request: NextRequest
): Promise<{ body: unknown } | { response: NextResponse }> {
  try {
    return { body: await request.json() };
  } catch {
    return {
      response: NextResponse.json(
        {
          success: false,
          code: "INVALID_INPUT",
          message: "유효하지 않은 JSON 요청 본문입니다.",
        },
        { status: 400 }
      ),
    };
  }
}

/** Storage errors are not echoed to the client; the message stays generic. */
function serverError(message: string): NextResponse {
  return NextResponse.json(
    { success: false, message },
    { status: 500, headers: NO_STORE_HEADERS }
  );
}

export async function GET(request: NextRequest) {
  try {
    const authResult = await loadAuthOrReject();
    if ("response" in authResult) return authResult.response;
    const { searchParams } = new URL(request.url);
    const result = await handleFollowsGet({
      auth: authResult.auth,
      repo: getDefaultFollowRepository(),
      requestedUserId: searchParams.get("userId"),
    });
    return NextResponse.json(result.body, {
      status: result.status,
      headers: NO_STORE_HEADERS,
    });
  } catch {
    return serverError("팔로우 목록 조회 중 오류가 발생했습니다.");
  }
}

export async function POST(request: NextRequest) {
  try {
    const authResult = await loadAuthOrReject();
    if ("response" in authResult) return authResult.response;
    const bodyResult = await readJsonBody(request);
    if ("response" in bodyResult) return bodyResult.response;
    const ledger = getDefaultLedgerRepository();
    const result = await handleFollowsPost({
      auth: authResult.auth,
      repo: getDefaultFollowRepository(),
      body: bodyResult.body,
      ensureOwner: async (actor) => {
        await ledger.ensureUser({
          userId: actor.id,
          nickname: actor.nickname,
          email: actor.email,
        });
      },
    });
    return NextResponse.json(result.body, { status: result.status });
  } catch {
    return serverError("팔로우 저장 중 오류가 발생했습니다.");
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const authResult = await loadAuthOrReject();
    if ("response" in authResult) return authResult.response;
    const bodyResult = await readJsonBody(request);
    if ("response" in bodyResult) return bodyResult.response;
    const result = await handleFollowsPatch({
      auth: authResult.auth,
      repo: getDefaultFollowRepository(),
      body: bodyResult.body,
    });
    return NextResponse.json(result.body, { status: result.status });
  } catch {
    return serverError("알림 설정 저장 중 오류가 발생했습니다.");
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const authResult = await loadAuthOrReject();
    if ("response" in authResult) return authResult.response;
    const { searchParams } = new URL(request.url);
    const result = await handleFollowsDelete({
      auth: authResult.auth,
      repo: getDefaultFollowRepository(),
      requestedUserId: searchParams.get("userId"),
      targetType: searchParams.get("targetType"),
      targetId: searchParams.get("targetId"),
    });
    return NextResponse.json(result.body, { status: result.status });
  } catch {
    return serverError("팔로우 해제 중 오류가 발생했습니다.");
  }
}
