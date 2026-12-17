/**
 * Pure auth helpers shared by the auth callback route, the auth modal, the
 * password reset page, and node tests. No runtime dependencies.
 */

const REDIRECT_BASE_ORIGIN = "https://pitchtrade.local";
// Control characters and backslashes are rejected outright: the URL parser
// silently strips tabs/newlines and treats `\` like `/`, both of which can turn
// an innocent-looking path into a protocol-relative external URL.
const UNSAFE_REDIRECT_CHARS = /[\u0000-\u001F\u007F\\]/;

/**
 * Return `rawNext` only when it is a same-origin relative path (`/...`);
 * otherwise return `fallback`. Blocks open redirects such as `//evil.com`,
 * `/\evil.com`, absolute URLs, and paths carrying control characters.
 */
export function sanitizeAuthRedirectPath(
  rawNext: string | null | undefined,
  fallback = "/"
): string {
  if (typeof rawNext !== "string") return fallback;
  const candidate = rawNext.trim();
  if (!candidate.startsWith("/") || candidate.startsWith("//")) return fallback;
  if (UNSAFE_REDIRECT_CHARS.test(candidate)) return fallback;

  try {
    const url = new URL(candidate, REDIRECT_BASE_ORIGIN);
    if (url.origin !== REDIRECT_BASE_ORIGIN) return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

/**
 * Build the absolute `/auth/callback?next=...` URL for Supabase redirects.
 * Always sanitizes `rawNext` to a same-origin path and URL-encodes it so query
 * parameters or nested paths survive OAuth and email verification hops intact.
 */
export function buildAuthCallbackUrl(
  origin: string,
  rawNext: string | null | undefined = "/"
): string {
  const safeNext = sanitizeAuthRedirectPath(rawNext, "/");
  return `${origin}/auth/callback?next=${encodeURIComponent(safeNext)}`;
}

/**
 * Translate a Supabase Auth error message (or error code) into Korean UI copy.
 * Specific patterns are checked before generic ones; unknown messages pass
 * through unchanged so no information is lost.
 */
export function translateSupabaseAuthError(rawMessage: string): string {
  const lower = rawMessage.toLowerCase();

  if (lower.includes("invalid login credentials") || lower.includes("invalid_credentials")) {
    return "이메일 또는 비밀번호가 일치하지 않습니다.";
  }
  if (lower.includes("email not confirmed") || lower.includes("email_not_confirmed")) {
    return "이메일 인증이 완료되지 않았습니다. 받은 편지함에서 인증 링크를 확인해주세요.";
  }
  if (lower.includes("user already registered")) {
    return "이미 가입된 이메일입니다. 로그인 탭을 이용해주세요.";
  }
  if (
    lower.includes("already been registered") ||
    lower.includes("email_exists")
  ) {
    return "이미 다른 계정에서 사용 중인 이메일입니다.";
  }
  if (
    lower.includes("should be different from the old password") ||
    lower.includes("same_password")
  ) {
    return "현재 비밀번호와 다른 새 비밀번호를 입력해주세요.";
  }
  if (lower.includes("password should be at least") || lower.includes("weak_password")) {
    return "비밀번호는 최소 6자 이상으로 입력해주세요.";
  }
  if (lower.includes("unable to validate email") || lower.includes("invalid email")) {
    return "올바른 이메일 형식을 입력해주세요.";
  }
  if (
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("over_email_send_rate_limit")
  ) {
    return "요청이 너무 많습니다. 잠시 후 다시 시도해주세요.";
  }
  if (lower.includes("manual linking") || lower.includes("manual_linking_disabled")) {
    return "계정 연동 기능이 아직 활성화되지 않았습니다. 잠시 후 다시 시도해주세요.";
  }
  if (
    lower.includes("identity is already linked") ||
    lower.includes("identity_already_exists")
  ) {
    return "이 Google 계정은 이미 다른 PitchTrade 계정에 연결되어 있습니다.";
  }
  if (
    lower.includes("at least 2 identities") ||
    lower.includes("single_identity_not_deletable")
  ) {
    return "로그인 수단이 1개뿐이라 해제할 수 없습니다.";
  }
  if (
    lower.includes("otp_expired") ||
    lower.includes("flow_state_expired") ||
    lower.includes("has expired") ||
    lower.includes("link is invalid") ||
    lower.includes("token has expired or is invalid")
  ) {
    return "인증 링크가 만료되었거나 올바르지 않습니다. 다시 요청해주세요.";
  }
  if (
    lower.includes("access_denied") ||
    lower.includes("user denied") ||
    lower.includes("cancel")
  ) {
    return "Google 로그인이 취소되었습니다.";
  }
  if (
    lower.includes("provider is not enabled") ||
    lower.includes("unsupported provider") ||
    lower.includes("bad_oauth") ||
    lower.includes("oauth")
  ) {
    return "Google 로그인을 처리하지 못했습니다. 잠시 후 다시 시도해주세요.";
  }
  if (lower.includes("failed to fetch") || lower.includes("network")) {
    return "네트워크 연결을 확인한 뒤 다시 시도해주세요.";
  }
  return rawMessage || "인증 처리 중 오류가 발생했습니다.";
}

/**
 * Whitelisted feedback codes carried in `?authNotice=` / `?authError=` after
 * auth redirects. Only these keys reach the UI, so a crafted link cannot inject
 * arbitrary (e.g. phishing) text into the page.
 */
export const AUTH_FEEDBACK_MESSAGES = {
  notice: {
    auth_completed: "인증이 완료되었습니다.",
    email_confirmed: "이메일 인증이 완료되었습니다. PitchTrade에 오신 것을 환영합니다.",
    email_change_confirmed:
      "이메일 변경 확인이 처리되었습니다. 이전·새 주소 양쪽 확인이 필요한 경우 나머지 메일도 확인해주세요.",
    password_updated: "비밀번호가 변경되었습니다.",
  },
  error: {
    oauth_cancelled: "Google 로그인이 취소되었습니다.",
    oauth_failed: "Google 로그인을 처리하지 못했습니다. 잠시 후 다시 시도해주세요.",
    link_expired: "인증 링크가 만료되었거나 이미 사용되었습니다. 다시 요청해주세요.",
    callback_failed: "인증을 완료하지 못했습니다. 다시 시도해주세요.",
    auth_unavailable: "현재 로그인 서비스를 사용할 수 없습니다.",
  },
} as const;

export type AuthNoticeCode = keyof typeof AUTH_FEEDBACK_MESSAGES.notice;
export type AuthErrorCode = keyof typeof AUTH_FEEDBACK_MESSAGES.error;

function lookupFeedback<T extends Record<string, string>>(
  table: T,
  code: string | null | undefined
): string | null {
  if (typeof code !== "string" || !code) return null;
  // `hasOwnProperty` keeps inherited keys such as `toString` or `__proto__` out.
  return Object.prototype.hasOwnProperty.call(table, code)
    ? table[code as keyof T]
    : null;
}

/** Korean copy for a whitelisted `authNotice` code; `null` for anything else. */
export function resolveAuthNoticeMessage(
  code: string | null | undefined
): string | null {
  return lookupFeedback(AUTH_FEEDBACK_MESSAGES.notice, code);
}

/** Korean copy for a whitelisted `authError` code; `null` for anything else. */
export function resolveAuthErrorMessage(
  code: string | null | undefined
): string | null {
  return lookupFeedback(AUTH_FEEDBACK_MESSAGES.error, code);
}
