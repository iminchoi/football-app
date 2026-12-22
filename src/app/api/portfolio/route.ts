import { NextRequest, NextResponse } from "next/server";
import { getAuthRequestContext } from "../../../lib/supabase/server.ts";
import { getDefaultLedgerRepository } from "../../../lib/repositories/ledgerRepository.ts";
import {
  handlePortfolioGet,
  handlePortfolioPost,
} from "../../../lib/auth/apiAuthService.ts";

/** Personal account data must never be stored by a browser or shared cache. */
const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const requestedUserId = searchParams.get("userId") ?? undefined;
  const requestedWalletId = searchParams.get("walletId") ?? undefined;
  const requestedNickname = searchParams.get("nickname") ?? undefined;
  const requestedEmail = searchParams.get("email") ?? undefined;
  const rawLimit = searchParams.get("limit");

  try {
    const auth = await getAuthRequestContext();
    const repo = getDefaultLedgerRepository();

    const result = await handlePortfolioGet({
      auth,
      repo,
      requestedUserId,
      requestedWalletId,
      requestedNickname,
      requestedEmail,
      limit: rawLimit,
    });

    return NextResponse.json(result.body, {
      status: result.status,
      headers: NO_STORE_HEADERS,
    });
  } catch (err: unknown) {
    console.error("[GET /api/portfolio]", err);
    return NextResponse.json(
      { success: false, message: "포트폴리오 조회 중 오류가 발생했습니다." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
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

    const repo = getDefaultLedgerRepository();

    const result = await handlePortfolioPost({
      auth,
      repo,
      body,
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err: unknown) {
    console.error("[POST /api/portfolio]", err);
    return NextResponse.json(
      { success: false, message: "포트폴리오 작업 처리 중 오류가 발생했습니다." },
      { status: 500 }
    );
  }
}
