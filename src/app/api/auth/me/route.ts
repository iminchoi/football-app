import { NextResponse } from "next/server";
import { isSupabaseAuthConfigured } from "../../../../lib/supabase/config.ts";
import { getAuthenticatedUser } from "../../../../lib/supabase/server.ts";
import { getDefaultLedgerRepository } from "../../../../lib/repositories/ledgerRepository.ts";

/** Personal account data must never be stored by a browser or shared cache. */
const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

/**
 * Inspect the server-verified Supabase Auth session and ensure the user exists
 * in the `users` table (`onConflictDoNothing`, initial 100,000 P seed).
 */
export async function GET() {
  const authEnabled = isSupabaseAuthConfigured();
  if (!authEnabled) {
    return NextResponse.json(
      { success: true, authEnabled: false, user: null },
      { headers: NO_STORE_HEADERS }
    );
  }

  try {
    const authUser = await getAuthenticatedUser();
    if (!authUser) {
      return NextResponse.json(
        { success: true, authEnabled: true, user: null },
        { headers: NO_STORE_HEADERS }
      );
    }

    const ledgerRepo = getDefaultLedgerRepository();
    const dbUser = await ledgerRepo.ensureUser({
      userId: authUser.id,
      email: authUser.email,
      nickname: authUser.nickname,
    });

    return NextResponse.json(
      {
        success: true,
        authEnabled: true,
        source: ledgerRepo.kind,
        user: {
          id: authUser.id,
          email: dbUser.email,
          name: dbUser.nickname,
          role: authUser.role,
          cash: dbUser.cashBalance,
          authProvider: "supabase" as const,
        },
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    console.error("[GET /api/auth/me]", err);
    return NextResponse.json(
      {
        success: false,
        authEnabled: true,
        user: null,
        message: "세션 확인 중 오류가 발생했습니다.",
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
