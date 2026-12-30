import { NextRequest, NextResponse } from "next/server";
import {
  ApiFootballError,
  ApiFootballProvider,
} from "@/lib/providers";
import {
  enrichMatchMetadata,
  getKstTodayStr,
  isValidDateStr,
  loadMatchesForDate,
} from "@/lib/matches/loadMatchesForDate";
import { toClientMatch } from "@/lib/matchFacts";
import { attachPricingRates } from "@/lib/repositories/fixturePricingInputsRepository";
import { applyPlayerListings } from "@/lib/repositories/playerListingRepository";
import { parseMatchesGetQuery } from "@/lib/validation/apiSchemas";

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const parsedQuery = parseMatchesGetQuery({
    date: searchParams.get("date"),
    fixtureId: searchParams.get("fixtureId"),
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

  const rawFixtureIdParam = parsedQuery.data.fixtureId ?? "";
  const rawDateParam = parsedQuery.data.date ?? "";

  const rawAfKey = process.env.API_FOOTBALL_KEY?.trim() ?? "";
  const isAfKeyConfigured = ApiFootballProvider.isConfigured(rawAfKey);

  // On-demand single-fixture detail lookup (`/api/matches?fixtureId=af-1557467` or `1557467`)
  if (rawFixtureIdParam) {
    const numericFixtureId = parsedQuery.data.numericFixtureId;
    if (!numericFixtureId || !isAfKeyConfigured) {
      return NextResponse.json(
        { source: "API_FOOTBALL", match: null, fromCache: false },
        { status: 200 }
      );
    }
    try {
      const afProvider = new ApiFootballProvider();
      const detail = await afProvider.fetchFixtureDetail(numericFixtureId);
      const [listedMatch] = detail.match
        ? await attachPricingRates(
            await applyPlayerListings([
              enrichMatchMetadata(detail.match, Boolean(detail.match.isInternational)),
            ])
          )
        : [null];
      return NextResponse.json({
        source: "API_FOOTBALL",
        fromCache: detail.fromCache,
        match: listedMatch ? toClientMatch(listedMatch, Date.now()) : null,
      });
    } catch (err: unknown) {
      const isProviderError = err instanceof ApiFootballError;
      if (!isProviderError) console.error("[GET /api/matches]", err);
      const message = isProviderError
        ? err.userMessage
        : "경기 상세 조회 중 오류가 발생했습니다.";
      return NextResponse.json(
        { source: "API_FOOTBALL", match: null, message },
        { status: 200 }
      );
    }
  }

  const targetDate = isValidDateStr(rawDateParam)
    ? rawDateParam
    : getKstTodayStr();
  return NextResponse.json(await loadMatchesForDate(targetDate));
}
