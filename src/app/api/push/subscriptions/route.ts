import { NextRequest, NextResponse } from "next/server";
import { getAuthRequestContext } from "../../../../lib/supabase/server.ts";
import type { AuthRequestContext } from "../../../../lib/auth/apiAuthService.ts";
import { getDefaultLedgerRepository } from "../../../../lib/repositories/ledgerRepository.ts";
import { getDefaultPushSubscriptionRepository } from "../../../../lib/repositories/pushSubscriptionRepository.ts";
import {
  handlePushSubscriptionsDelete,
  handlePushSubscriptionsGet,
  handlePushSubscriptionsPost,
} from "../../../../lib/push/pushApiService.ts";
import { getWebPushConfig } from "../../../../lib/push/webPushService.ts";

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
    const result = await handlePushSubscriptionsGet({
      auth: authResult.auth,
      repo: getDefaultPushSubscriptionRepository(),
      webPushConfig: getWebPushConfig(),
      requestedUserId: searchParams.get("userId"),
      endpoint: searchParams.get("endpoint"),
    });
    return NextResponse.json(result.body, {
      status: result.status,
      headers: NO_STORE_HEADERS,
    });
  } catch {
    return serverError("푸시 알림 상태 조회 중 오류가 발생했습니다.");
  }
}

export async function POST(request: NextRequest) {
  try {
    const authResult = await loadAuthOrReject();
    if ("response" in authResult) return authResult.response;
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
    const ledger = getDefaultLedgerRepository();
    const result = await handlePushSubscriptionsPost({
      auth: authResult.auth,
      repo: getDefaultPushSubscriptionRepository(),
      webPushConfig: getWebPushConfig(),
      body,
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
    return serverError("푸시 알림 구독 저장 중 오류가 발생했습니다.");
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const authResult = await loadAuthOrReject();
    if ("response" in authResult) return authResult.response;
    const { searchParams } = new URL(request.url);
    const result = await handlePushSubscriptionsDelete({
      auth: authResult.auth,
      repo: getDefaultPushSubscriptionRepository(),
      requestedUserId: searchParams.get("userId"),
      endpoint: searchParams.get("endpoint"),
    });
    return NextResponse.json(result.body, { status: result.status });
  } catch {
    return serverError("푸시 알림 구독 해제 중 오류가 발생했습니다.");
  }
}
