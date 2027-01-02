/**
 * Pure helpers deciding whether Next.js middleware needs to contact Supabase Auth
 * to refresh session cookies.
 *
 * Route Handlers under `/api/*` and `/auth/callback` authenticate and refresh
 * cookies themselves via `createSupabaseServerClient`, so running `getUser()` in
 * middleware duplicates an upstream Auth round-trip on authenticated API calls
 * and adds one to public APIs (`/api/matches`, `/api/squad-feed`, etc.).
 */

const SUPABASE_SESSION_COOKIE_RE = /^sb-.+-auth-token(?:\.\d+)?$/;

export interface MiddlewareCookieLike {
  name: string;
}

/** True when the request carries a Supabase SSR session cookie (single or chunked). */
export function hasSupabaseSessionCookie(
  cookies: readonly MiddlewareCookieLike[]
): boolean {
  return cookies.some((cookie) => SUPABASE_SESSION_COOKIE_RE.test(cookie.name));
}

/**
 * Whether middleware should invoke `supabase.auth.getUser()` to refresh cookies
 * before rendering a page. API routes and the OAuth callback handle their own
 * cookies directly; anonymous page requests have no session to refresh.
 */
export function shouldRefreshSessionInMiddleware(
  pathname: string,
  cookies: readonly MiddlewareCookieLike[]
): boolean {
  if (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/auth/callback" ||
    pathname.startsWith("/auth/callback/")
  ) {
    return false;
  }
  return hasSupabaseSessionCookie(cookies);
}
