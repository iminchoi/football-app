import { NextRequest, NextResponse } from "next/server";
import { getAuthRequestContext } from "../../../lib/supabase/server.ts";
import { getDefaultNotificationRepository } from "../../../lib/repositories/notificationRepository.ts";
import {
  handleNotificationsGet,
  handleNotificationsPatch,
} from "../../../lib/follow/followApiService.ts";

const AUTH_REQUIRED_BODY = {
  success: false,
  code: "AUTH_REQUIRED",
  message: "로그인이 필요한 서비스입니다.",
};

/** Personal account data must never be stored by a browser or shared cache. */
const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  try {
    const auth = await getAuthRequestContext();
    if (auth.authConfigured && !auth.sessionUser) {
      return NextResponse.json(AUTH_REQUIRED_BODY, {
        status: 401,
        headers: NO_STORE_HEADERS,
      });
    }
    const { searchParams } = new URL(request.url);
    const result = await handleNotificationsGet({
      auth,
      repo: getDefaultNotificationRepository(),
      requestedUserId: searchParams.get("userId"),
      limit: searchParams.get("limit"),
    });
    return NextResponse.json(result.body, {
      status: result.status,
      headers: NO_STORE_HEADERS,
    });
  } catch {
    return NextResponse.json(
      { success: false, message: "알림 조회 중 오류가 발생했습니다." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const auth = await getAuthRequestContext();
    if (auth.authConfigured && !auth.sessionUser) {
      return NextResponse.json(AUTH_REQUIRED_BODY, { status: 401 });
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
    const result = await handleNotificationsPatch({
      auth,
      repo: getDefaultNotificationRepository(),
      body,
    });
    return NextResponse.json(result.body, { status: result.status });
  } catch {
    return NextResponse.json(
      { success: false, message: "알림 읽음 처리 중 오류가 발생했습니다." },
      { status: 500 }
    );
  }
}
