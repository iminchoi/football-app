/**
 * App-wide "sign in first" request. Components deep inside modals call
 * `requestLogin()` instead of threading an auth-modal callback through every
 * layer; `HomeClient` listens for the event and opens `AuthModal` with the notice.
 */

export const LOGIN_REQUEST_EVENT = "pitchtrade:login-request";

export const FOLLOW_LOGIN_REQUIRED_MESSAGE =
  "로그인이 필요합니다. 로그인하면 리그·팀·선수를 팔로우하고 경기 시작 알림을 받을 수 있습니다.";

export interface LoginRequestDetail {
  message: string;
}

export function requestLogin(message: string = FOLLOW_LOGIN_REQUIRED_MESSAGE): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<LoginRequestDetail>(LOGIN_REQUEST_EVENT, { detail: { message } })
  );
}
