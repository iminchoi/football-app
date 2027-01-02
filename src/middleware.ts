import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { getSupabaseAuthConfig } from "./lib/supabase/config";
import { shouldRefreshSessionInMiddleware } from "./lib/supabase/middlewareGuard";

export async function middleware(request: NextRequest) {
  const config = getSupabaseAuthConfig();
  if (!config) {
    return NextResponse.next({ request });
  }

  const requestCookies = request.cookies.getAll();
  if (!shouldRefreshSessionInMiddleware(request.nextUrl.pathname, requestCookies)) {
    return NextResponse.next({ request });
  }

  let response = NextResponse.next({ request });

  const supabase = createServerClient(config.url, config.anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }
        response = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
      },
    },
  });

  // Refresh session cookies if expired so Server Components see fresh auth.
  try {
    await supabase.auth.getUser();
  } catch {
    // Non-fatal: downstream handlers evaluate auth state cleanly.
  }

  return response;
}

export const config = {
  matcher: [
    "/((?!api(?:/|$)|auth/callback(?:/|$)|_next/static|_next/image|favicon.ico|sw.js|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
