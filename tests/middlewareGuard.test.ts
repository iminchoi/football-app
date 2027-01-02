import assert from "node:assert/strict";
import test from "node:test";
import {
  hasSupabaseSessionCookie,
  shouldRefreshSessionInMiddleware,
} from "../src/lib/supabase/middlewareGuard.ts";

test("detects single and chunked Supabase session cookies and ignores verifier/other cookies", () => {
  assert.equal(hasSupabaseSessionCookie([]), false);
  assert.equal(hasSupabaseSessionCookie([{ name: "theme" }]), false);
  assert.equal(
    hasSupabaseSessionCookie([{ name: "sb-projref-auth-token-code-verifier" }]),
    false
  );
  assert.equal(
    hasSupabaseSessionCookie([{ name: "sb-projref-auth-token" }]),
    true
  );
  assert.equal(
    hasSupabaseSessionCookie([{ name: "sb-projref-auth-token.0" }]),
    true
  );
});

test("skips middleware session refresh for API routes, auth callback, and anonymous page loads", () => {
  const sessionCookies = [{ name: "sb-projref-auth-token.0" }];

  assert.equal(shouldRefreshSessionInMiddleware("/api/matches", sessionCookies), false);
  assert.equal(shouldRefreshSessionInMiddleware("/api/portfolio", sessionCookies), false);
  assert.equal(shouldRefreshSessionInMiddleware("/api/orders", sessionCookies), false);
  assert.equal(shouldRefreshSessionInMiddleware("/api", sessionCookies), false);
  assert.equal(shouldRefreshSessionInMiddleware("/auth/callback", sessionCookies), false);

  assert.equal(shouldRefreshSessionInMiddleware("/", []), false);
  assert.equal(shouldRefreshSessionInMiddleware("/leagues", [{ name: "other" }]), false);

  assert.equal(shouldRefreshSessionInMiddleware("/", sessionCookies), true);
  assert.equal(shouldRefreshSessionInMiddleware("/leagues", sessionCookies), true);
  assert.equal(shouldRefreshSessionInMiddleware("/leagues/lg-1", sessionCookies), true);
  assert.equal(shouldRefreshSessionInMiddleware("/auth/reset-password", sessionCookies), true);
});
