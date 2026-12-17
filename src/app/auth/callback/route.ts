import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { getSupabaseAuthConfig } from "../../../lib/supabase/config.ts";
import {
  sanitizeAuthRedirectPath,
  type AuthErrorCode,
  type AuthNoticeCode,
} from "../../../lib/supabase/authHelpers.ts";

const RESET_PASSWORD_PATH = "/auth/reset-password";

/** Email link types this callback accepts for `verifyOtp({ token_hash, type })`. */
const VERIFY_OTP_TYPES = [
  "signup",
  "recovery",
  "email_change",
  "magiclink",
  "invite",
  "email",
] as const;
type CallbackOtpType = (typeof VERIFY_OTP_TYPES)[number];

/** Supabase error codes meaning the link or PKCE flow is no longer usable. */
const EXPIRED_ERROR_CODES = new Set(["otp_expired", "flow_state_expired"]);

interface PendingCookie {
  name: string;
  value: string;
  options: CookieOptions;
}

function isCallbackOtpType(value: string | null): value is CallbackOtpType {
  return (
    value !== null && (VERIFY_OTP_TYPES as readonly string[]).includes(value)
  );
}

function noticeForOtpType(type: CallbackOtpType): AuthNoticeCode {
  return type === "email_change" ? "email_change_confirmed" : "email_confirmed";
}

function isExpiredAuthError(error: { code?: string; message: string }): boolean {
  if (error.code && EXPIRED_ERROR_CODES.has(error.code)) return true;
  const lower = error.message.toLowerCase();
  return lower.includes("expired") || lower.includes("invalid");
}

/**
 * Landing route for Supabase OAuth and email links (`?code=` PKCE exchange or
 * `?token_hash=&type=` OTP verification). Session cookies written during the
 * exchange are copied onto the returned redirect so they survive the hop.
 * Feedback is passed to the home page only as whitelisted codes.
 */
export async function GET(request: NextRequest) {
  const requestUrl = new URL(request.url);
  const params = requestUrl.searchParams;
  const pendingCookies: PendingCookie[] = [];
  const pendingHeaders: Record<string, string> = {};

  const redirectTo = (pathWithQuery: string): NextResponse => {
    const response = NextResponse.redirect(
      new URL(pathWithQuery, requestUrl.origin)
    );
    for (const { name, value, options } of pendingCookies) {
      response.cookies.set(name, value, options);
    }
    for (const [key, value] of Object.entries(pendingHeaders)) {
      response.headers.set(key, value);
    }
    return response;
  };
  const redirectWithError = (code: AuthErrorCode) =>
    redirectTo(`/?authError=${code}`);
  const redirectOnSuccess = (next: string, notice: AuthNoticeCode) => {
    if (next !== "/") return redirectTo(next);
    return redirectTo(`/?authNotice=${notice}`);
  };

  // Provider/verify errors arrive as query params (e.g. user cancelled Google consent).
  const providerError = params.get("error");
  const providerErrorCode = params.get("error_code");
  if (providerError || providerErrorCode) {
    if (providerErrorCode && EXPIRED_ERROR_CODES.has(providerErrorCode)) {
      return redirectWithError("link_expired");
    }
    return redirectWithError(
      providerError === "access_denied" ? "oauth_cancelled" : "oauth_failed"
    );
  }

  const config = getSupabaseAuthConfig();
  if (!config) return redirectWithError("auth_unavailable");

  const supabase = createServerClient(config.url, config.anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        for (const cookie of cookiesToSet) {
          request.cookies.set(cookie.name, cookie.value);
          pendingCookies.push(cookie);
        }
        Object.assign(pendingHeaders, headers);
      },
    },
  });

  const next = sanitizeAuthRedirectPath(params.get("next"), "/");
  const code = params.get("code");
  const tokenHash = params.get("token_hash");
  const otpType = params.get("type");

  try {
    if (code) {
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      if (error) {
        return redirectWithError(
          isExpiredAuthError(error) ? "link_expired" : "callback_failed"
        );
      }
      return redirectOnSuccess(next, "auth_completed");
    }

    if (tokenHash && isCallbackOtpType(otpType)) {
      const { error } = await supabase.auth.verifyOtp({
        token_hash: tokenHash,
        type: otpType,
      });
      if (error) {
        return redirectWithError(
          isExpiredAuthError(error) ? "link_expired" : "callback_failed"
        );
      }
      // A recovery link always ends on the reset form, whatever `next` says.
      if (otpType === "recovery") return redirectTo(RESET_PASSWORD_PATH);
      return redirectOnSuccess(next, noticeForOtpType(otpType));
    }
  } catch {
    return redirectWithError("callback_failed");
  }

  return redirectWithError("callback_failed");
}
