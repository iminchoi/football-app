import { NextRequest, NextResponse } from "next/server";
import {
  INITIAL_MATCHES,
  INITIAL_PLAYERS,
  NATIONAL_TEAM_DUMMY_MATCHES,
} from "@/data/dummyData";
import { getAuthRequestContext } from "../../../lib/supabase/server.ts";
import { getDefaultLedgerRepository } from "../../../lib/repositories/ledgerRepository.ts";
import { getDefaultFixtureCacheRepository } from "../../../lib/repositories/fixtureCacheRepository.ts";
import { getDefaultFixturePricingInputsRepository } from "../../../lib/repositories/fixturePricingInputsRepository.ts";
import { ApiFootballProvider } from "../../../lib/providers/ApiFootballProvider.ts";
import { getDefaultPlayerListingRepository } from "../../../lib/repositories/playerListingRepository.ts";
import {
  createOrderPriceVerifier,
  type OrderPriceVerifier,
} from "../../../lib/orders/orderPriceVerifier.ts";
import {
  handleOrdersGet,
  handleOrdersPost,
} from "../../../lib/auth/apiAuthService.ts";

const STATIC_MATCHES = [...INITIAL_MATCHES, ...NATIONAL_TEAM_DUMMY_MATCHES];
const verifierByCache = new WeakMap<
  ReturnType<typeof getDefaultFixtureCacheRepository>,
  OrderPriceVerifier
>();

function getServerOrderPriceVerifier(): OrderPriceVerifier {
  const fixtureCache = getDefaultFixtureCacheRepository();
  const cached = verifierByCache.get(fixtureCache);
  if (cached) return cached;
  const created = createOrderPriceVerifier({
    fixtureCache,
    pricingInputs: getDefaultFixturePricingInputsRepository(),
    playerListings: getDefaultPlayerListingRepository(),
    staticPlayers: INITIAL_PLAYERS,
    staticMatches: STATIC_MATCHES,
    refreshFixture: (fixtureId, maxAgeMs) =>
      new ApiFootballProvider().fetchFreshFixtureDetail(fixtureId, maxAgeMs),
    hasRealFeed: ApiFootballProvider.isConfigured(),
  });
  verifierByCache.set(fixtureCache, created);
  return created;
}

/** Personal account data must never be stored by a browser or shared cache. */
const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const requestedUserId = searchParams.get("userId") ?? undefined;
  const requestedWalletId = searchParams.get("walletId") ?? undefined;
  const rawLimit = searchParams.get("limit");

  try {
    const auth = await getAuthRequestContext();
    const repo = getDefaultLedgerRepository();

    const result = await handleOrdersGet({
      auth,
      repo,
      requestedUserId,
      requestedWalletId,
      limit: rawLimit,
    });

    return NextResponse.json(result.body, {
      status: result.status,
      headers: NO_STORE_HEADERS,
    });
  } catch (err: unknown) {
    console.error("[GET /api/orders]", err);
    return NextResponse.json(
      { success: false, message: "체결 원장 조회 중 오류가 발생했습니다." },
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
    const priceVerifier = getServerOrderPriceVerifier();

    const result = await handleOrdersPost({
      auth,
      repo,
      body,
      priceVerifier,
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (err: unknown) {
    console.error("[POST /api/orders]", err);
    return NextResponse.json(
      { success: false, message: "주문 체결 처리 중 서버 오류가 발생했습니다." },
      { status: 500 }
    );
  }
}
