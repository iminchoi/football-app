"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  X,
  User,
  LogIn,
  UserPlus,
  Lock,
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Smile,
  LogOut,
  Loader2,
  Coins,
  Info,
  Mail,
  KeyRound,
  Link2,
  ArrowLeft,
  Trophy,
  ChevronRight,
} from "lucide-react";
import type { UserIdentity } from "@supabase/supabase-js";
import { useTradeStore } from "@/store/useTradeStore";
import { isSupabaseAuthConfigured } from "@/lib/supabase/config";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import {
  buildAuthCallbackUrl as buildSafeAuthCallbackUrl,
  translateSupabaseAuthError,
} from "@/lib/supabase/authHelpers";
import ModalPortal from "@/components/ModalPortal";
import { LeagueBadgeSummary } from "@/components/leagues/LeagueBadgePill";
import { useUserLeagueBadges } from "@/components/leagues/useUserLeagueBadges";
import type { UserSession } from "@/types";

type AuthMode = "LOGIN" | "SIGNUP" | "FORGOT_PASSWORD";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SUPABASE_MIN_PASSWORD_LENGTH = 6;

const INPUT_CLASS =
  "h-12 w-full rounded-2xl border border-[#D5DDE5] bg-[#F6F8F7] pl-10 pr-10 text-sm font-semibold text-[#0F172A] placeholder:text-[13px] placeholder:font-normal placeholder:text-[#475569] focus:border-[#00985F] focus:bg-[#FFFFFF] focus:ring-2 focus:ring-[#00985F]/15 focus:outline-none transition disabled:opacity-60";
const PRIMARY_BUTTON_CLASS =
  "flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-[#00985F] text-sm font-extrabold text-white shadow-sm transition hover:bg-[#007A4D] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60";
const SECONDARY_BUTTON_CLASS =
  "flex h-11 w-full items-center justify-center gap-2 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] text-[13px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:bg-[#F6F8F7] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60";

/** Absolute callback URL for Supabase redirects; sanitizes and URL-encodes `next`. */
function buildAuthCallbackUrl(next: string): string {
  return buildSafeAuthCallbackUrl(window.location.origin, next);
}

function describeAuthError(err: unknown, fallback: string): string {
  return err instanceof Error ? translateSupabaseAuthError(err.message) : fallback;
}

function FeedbackBanner({
  tone,
  text,
}: {
  tone: "info" | "error";
  text: string;
}) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={`flex items-start gap-2 rounded-2xl border px-3.5 py-2.5 text-[13px] font-bold ${
        tone === "error"
          ? "border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]"
          : "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
      }`}
    >
      {tone === "error" ? (
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
      ) : (
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
      )}
      <span>{text}</span>
    </div>
  );
}

function GoogleButton({
  disabled,
  onClick,
}: {
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={SECONDARY_BUTTON_CLASS}
    >
      <span
        aria-hidden="true"
        className="flex h-5 w-5 items-center justify-center rounded-full border border-[#D5DDE5] text-[12px] font-black text-[#0F172A]"
      >
        G
      </span>
      <span>Google로 계속하기</span>
    </button>
  );
}

/**
 * Account-panel link to `/leagues` with a compact top-3 badge summary. It
 * mounts only while the modal is open, so closing the modal aborts the fetch.
 */
function LeagueLinkCard({
  userId,
  onNavigate,
}: {
  userId: string;
  onNavigate: () => void;
}) {
  const badges = useUserLeagueBadges(userId);
  return (
    <Link
      href="/leagues"
      onClick={onNavigate}
      className="flex flex-col gap-2 rounded-2xl border border-[#6EE7B7] bg-[#ECFDF5] px-3.5 py-2.5 text-[13px] font-extrabold text-[#007A4D] transition hover:border-[#00985F] hover:bg-[#FFFFFF]"
    >
      <span className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <Trophy className="h-4 w-4 shrink-0" />
          <span>친구 리그 / 내 리그</span>
        </span>
        <ChevronRight className="h-4 w-4 shrink-0" />
      </span>
      {badges.length > 0 && <LeagueBadgeSummary badges={badges} />}
    </Link>
  );
}

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Why sign-in was requested (e.g. a guest tapped follow); shown above the form. */
  noticeMessage?: string | null;
  /** Same-origin return path after OAuth or email confirmation (defaults to `"/"`). */
  redirectPath?: string;
}

export default function AuthModal({
  isOpen,
  onClose,
  noticeMessage,
  redirectPath = "/",
}: AuthModalProps) {
  const user = useTradeStore((s) => s.user);
  const login = useTradeStore((s) => s.login);
  const signup = useTradeStore((s) => s.signup);
  const signOutAll = useTradeStore((s) => s.signOutAll);
  const syncAuthSessionFromServer = useTradeStore(
    (s) => s.syncAuthSessionFromServer
  );

  const isSupabaseMode = isSupabaseAuthConfigured();

  const [mode, setMode] = useState<AuthMode>("LOGIN");
  const [userId, setUserId] = useState<string>("");
  const [nickname, setNickname] = useState<string>("");
  const [password, setPassword] = useState<string>("");
  const [confirmPassword, setConfirmPassword] = useState<string>("");
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [showConfirmPassword, setShowConfirmPassword] =
    useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isAccountBusy, setIsAccountBusy] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [unconfirmedEmail, setUnconfirmedEmail] = useState<string | null>(null);
  const backdropPressRef = useRef<boolean>(false);

  if (!isOpen) return null;

  const isBusy = isSubmitting || isAccountBusy;
  const showAccountSettings = isSupabaseMode && user !== null;

  const trimmedId = userId.trim();
  const hasIdSpace = /\s/.test(trimmedId);
  const isEmailValid = EMAIL_PATTERN.test(trimmedId);
  const isIdLengthValid = isSupabaseMode
    ? isEmailValid
    : trimmedId.length >= 3 && trimmedId.length <= 20;
  const isIdValid = trimmedId.length > 0 && !hasIdSpace && isIdLengthValid;
  const minPasswordLength = isSupabaseMode ? SUPABASE_MIN_PASSWORD_LENGTH : 4;
  const isPasswordLengthValid = password.length >= minPasswordLength;
  const hasConfirmInput = confirmPassword.length > 0;
  const isPasswordMatch =
    hasConfirmInput && password.length > 0 && password === confirmPassword;

  const clearMessages = () => {
    setErrorMsg(null);
    setInfoMsg(null);
    setUnconfirmedEmail(null);
  };

  const resetFormState = () => {
    setUserId("");
    setNickname("");
    setPassword("");
    setConfirmPassword("");
    setShowPassword(false);
    setShowConfirmPassword(false);
    setIsSubmitting(false);
    clearMessages();
  };

  const handleClose = () => {
    if (isBusy) return;
    clearMessages();
    if (mode === "FORGOT_PASSWORD") setMode("LOGIN");
    onClose();
  };

  const handleSwitchMode = (nextMode: AuthMode) => {
    if (isSubmitting) return;
    setMode(nextMode);
    clearMessages();
    setConfirmPassword("");
  };

  const handleGoogleSignIn = async () => {
    if (isSubmitting) return;
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg("현재 로그인 서비스를 사용할 수 없습니다.");
      return;
    }
    setIsSubmitting(true);
    clearMessages();
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: buildAuthCallbackUrl(redirectPath) },
      });
      if (error) {
        setErrorMsg(translateSupabaseAuthError(error.message));
        setIsSubmitting(false);
      }
      // On success the browser leaves for Google; keep the loading state.
    } catch (err: unknown) {
      setErrorMsg(describeAuthError(err, "Google 로그인 요청 중 오류가 발생했습니다."));
      setIsSubmitting(false);
    }
  };

  const handleResendConfirmation = async () => {
    if (isSubmitting || !unconfirmedEmail) return;
    const supabase = getSupabaseBrowserClient();
    if (!supabase) return;
    setIsSubmitting(true);
    try {
      const { error } = await supabase.auth.resend({
        type: "signup",
        email: unconfirmedEmail,
        options: { emailRedirectTo: buildAuthCallbackUrl(redirectPath) },
      });
      if (error) {
        setErrorMsg(translateSupabaseAuthError(error.message));
      } else {
        setErrorMsg(null);
        setUnconfirmedEmail(null);
        setInfoMsg("인증 메일을 다시 보냈습니다. 받은 편지함을 확인해주세요.");
      }
    } catch (err: unknown) {
      setErrorMsg(describeAuthError(err, "인증 메일 재발송 중 오류가 발생했습니다."));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    const cleanEmail = userId.trim();
    if (!EMAIL_PATTERN.test(cleanEmail)) {
      setErrorMsg("올바른 이메일 형식을 입력해주세요.");
      return;
    }
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setErrorMsg("현재 로그인 서비스를 사용할 수 없습니다.");
      return;
    }
    setIsSubmitting(true);
    clearMessages();
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: buildAuthCallbackUrl("/auth/reset-password"),
      });
      if (error) {
        setErrorMsg(translateSupabaseAuthError(error.message));
      } else {
        // Same copy whether or not the address is registered (no account probing).
        setInfoMsg(
          "입력한 이메일로 가입된 계정이 있으면 비밀번호 재설정 메일이 발송됩니다. 받은 편지함을 확인해주세요."
        );
      }
    } catch (err: unknown) {
      setErrorMsg(describeAuthError(err, "재설정 메일 요청 중 오류가 발생했습니다."));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    const cleanId = userId.trim();
    const cleanNickname = nickname.trim();

    if (!cleanId) {
      setErrorMsg(
        isSupabaseMode ? "이메일을 입력해주세요." : "아이디를 입력해주세요."
      );
      return;
    }
    if (/\s/.test(cleanId)) {
      setErrorMsg(
        isSupabaseMode
          ? "이메일에는 공백을 포함할 수 없습니다."
          : "아이디에는 공백을 포함할 수 없습니다."
      );
      return;
    }
    if (isSupabaseMode && !EMAIL_PATTERN.test(cleanId)) {
      setErrorMsg("올바른 이메일 형식을 입력해주세요.");
      return;
    }
    if (!password) {
      setErrorMsg("비밀번호를 입력해주세요.");
      return;
    }

    if (mode === "SIGNUP") {
      if (!isSupabaseMode && (cleanId.length < 3 || cleanId.length > 20)) {
        setErrorMsg("아이디는 3자 이상 20자 이하로 입력해주세요.");
        return;
      }
      if (password.length < minPasswordLength) {
        setErrorMsg(
          `비밀번호는 최소 ${minPasswordLength}자 이상으로 입력해주세요.`
        );
        return;
      }
      if (password !== confirmPassword) {
        setErrorMsg("비밀번호와 비밀번호 확인이 일치하지 않습니다.");
        return;
      }
    }

    setIsSubmitting(true);
    clearMessages();

    if (isSupabaseMode) {
      const supabase = getSupabaseBrowserClient();
      if (!supabase) {
        setErrorMsg("현재 로그인 서비스를 사용할 수 없습니다.");
        setIsSubmitting(false);
        return;
      }

      try {
        if (mode === "SIGNUP") {
          const resolvedNickname =
            cleanNickname || cleanId.split("@")[0] || "트레이더";
          const { data, error } = await supabase.auth.signUp({
            email: cleanId,
            password,
            options: {
              data: { nickname: resolvedNickname },
              emailRedirectTo: buildAuthCallbackUrl(redirectPath),
            },
          });
          if (error) {
            setErrorMsg(translateSupabaseAuthError(error.message));
            setIsSubmitting(false);
            return;
          }
          if (!data.session) {
            setInfoMsg(
              "가입 확인 이메일을 발송했습니다. 이메일 인증을 완료한 뒤 로그인해주세요."
            );
            setMode("LOGIN");
            setPassword("");
            setConfirmPassword("");
            setIsSubmitting(false);
            return;
          }
        } else {
          const { error } = await supabase.auth.signInWithPassword({
            email: cleanId,
            password,
          });
          if (error) {
            const isUnconfirmed =
              error.code === "email_not_confirmed" ||
              error.message.toLowerCase().includes("email not confirmed");
            setUnconfirmedEmail(isUnconfirmed ? cleanId : null);
            setErrorMsg(translateSupabaseAuthError(error.message));
            setIsSubmitting(false);
            return;
          }
        }

        // Sync cookie session and ensure `users` table record (100,000 P initial seed)
        await syncAuthSessionFromServer();
        resetFormState();
        onClose();
        return;
      } catch (err: unknown) {
        setErrorMsg(describeAuthError(err, "인증 요청 중 오류가 발생했습니다."));
        setIsSubmitting(false);
        return;
      }
    }

    setTimeout(() => {
      const res =
        mode === "SIGNUP"
          ? signup(cleanId, password, cleanNickname || undefined)
          : login(cleanId, password);

      if (!res.success) {
        setErrorMsg(res.message);
        setIsSubmitting(false);
        return;
      }

      resetFormState();
      onClose();
    }, 180);
  };

  const headerBadge = showAccountSettings
    ? "ACCOUNT"
    : mode === "SIGNUP"
    ? "SIGN UP"
    : mode === "FORGOT_PASSWORD"
    ? "RESET"
    : "LOGIN";

  return (
    <ModalPortal onClose={handleClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-modal-title"
        className="fixed inset-0 z-[90] flex items-center justify-center bg-black/55 px-4"
        onMouseDown={(e) => {
          backdropPressRef.current = e.target === e.currentTarget;
        }}
        onClick={(e) => {
          // Close only when the press also started on the backdrop, so dragging
          // a text selection out of an input does not dismiss the modal.
          if (e.target === e.currentTarget && backdropPressRef.current) {
            handleClose();
          }
          backdropPressRef.current = false;
        }}
      >
        <div className="w-full max-w-[420px] max-h-[92vh] overflow-y-auto rounded-3xl border border-[#D5DDE5] bg-[#FFFFFF] shadow-[0_20px_50px_rgba(15,23,42,0.18)]">
          {/* Header */}
          <div className="relative border-b border-[#D5DDE5] bg-[#FFFFFF] px-6 pt-6 pb-5">
            <button
              type="button"
              onClick={handleClose}
              disabled={isBusy}
              aria-label="닫기"
              title="닫기"
              className="absolute right-5 top-5 flex h-9 w-9 items-center justify-center rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] text-[#475569] transition hover:bg-[#EFF4F2] hover:text-[#0F172A] active:scale-95 disabled:opacity-50"
            >
              <X className="h-4 w-4" />
            </button>

            <div className="flex items-center gap-3 pr-10">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#00985F] text-base font-black tracking-tight text-white shadow-sm">
                PT
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <h2
                    id="auth-modal-title"
                    className="text-lg font-extrabold tracking-tight text-[#0F172A]"
                  >
                    Pitch<span className="text-[#00985F]">Trade</span>
                  </h2>
                  <span className="rounded-md border border-[#6EE7B7] bg-[#ECFDF5] px-1.5 py-0.5 text-[12px] font-extrabold text-[#007A4D]">
                    {headerBadge}
                  </span>
                </div>
                <p className="mt-1 text-xs font-medium text-[#475569]">
                  {showAccountSettings
                    ? "계정 설정 및 프로필"
                    : "실시간 축구 선수 데이터 기반 시세 트레이딩 플랫폼"}
                </p>
              </div>
            </div>
          </div>

          {/* Body */}
          <div className="space-y-4 px-6 pt-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
            {noticeMessage && !user && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-2xl border border-[#6EE7B7] bg-[#ECFDF5] px-3.5 py-2.5 text-[13px] font-bold leading-relaxed text-[#007A4D]"
              >
                <Info className="mt-0.5 h-4 w-4 shrink-0" />
                <span className="min-w-0">{noticeMessage}</span>
              </div>
            )}
            {showAccountSettings && user ? (
              <AccountSettingsPanel
                user={user}
                onClose={handleClose}
                onBusyChange={setIsAccountBusy}
                onSignOut={async () => {
                  await signOutAll();
                  resetFormState();
                }}
                onSessionChanged={() =>
                  syncAuthSessionFromServer({ force: true })
                }
              />
            ) : (
              <>
                {/* Demo mode: account switching keeps the local session notice */}
                {user && (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 rounded-2xl border border-[#D5DDE5] bg-[#F6F8F7] px-3.5 py-2.5 text-xs">
                      <div className="min-w-0">
                        <span className="block text-[12px] font-medium text-[#475569]">
                          현재 접속 중인 계정
                        </span>
                        <p className="mt-0.5 truncate font-extrabold text-[#0F172A]">
                          {user.name}{" "}
                          <span className="font-mono font-normal text-[#475569]">
                            ({user.email ?? `@${user.id}`})
                          </span>
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          void signOutAll().then(() => {
                            resetFormState();
                          });
                        }}
                        disabled={isSubmitting}
                        className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 py-1.5 text-[12px] font-bold text-[#475569] transition hover:border-[#FDA4AF] hover:bg-[#FFF1F2] hover:text-[#BE123C] active:scale-95"
                      >
                        <LogOut className="h-3 w-3" />
                        <span>로그아웃</span>
                      </button>
                    </div>

                    <LeagueLinkCard userId={user.id} onNavigate={handleClose} />
                  </div>
                )}

                {mode === "FORGOT_PASSWORD" ? (
                  <form
                    onSubmit={handleForgotPassword}
                    className="space-y-3.5"
                    noValidate
                  >
                    <button
                      type="button"
                      onClick={() => handleSwitchMode("LOGIN")}
                      disabled={isSubmitting}
                      className="inline-flex items-center gap-1 text-[13px] font-bold text-[#475569] transition hover:text-[#0F172A]"
                    >
                      <ArrowLeft className="h-4 w-4" />
                      <span>로그인으로 돌아가기</span>
                    </button>
                    <div>
                      <h3 className="text-[15px] font-extrabold text-[#0F172A]">
                        비밀번호 재설정
                      </h3>
                      <p className="mt-1 text-[13px] font-medium text-[#475569]">
                        가입한 이메일을 입력하면 비밀번호 재설정 링크를 보내드립니다.
                      </p>
                    </div>
                    <div className="relative">
                      <Mail className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#475569]" />
                      <input
                        id="auth-forgot-email"
                        type="email"
                        autoComplete="email"
                        aria-label="가입한 이메일"
                        disabled={isSubmitting}
                        value={userId}
                        onChange={(e) => {
                          setUserId(e.target.value);
                          if (errorMsg) setErrorMsg(null);
                        }}
                        placeholder="name@example.com"
                        className={INPUT_CLASS}
                      />
                    </div>
                    {infoMsg && <FeedbackBanner tone="info" text={infoMsg} />}
                    {errorMsg && <FeedbackBanner tone="error" text={errorMsg} />}
                    <button
                      type="submit"
                      disabled={isSubmitting}
                      className={PRIMARY_BUTTON_CLASS}
                    >
                      {isSubmitting ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Mail className="h-4 w-4" />
                      )}
                      <span>재설정 메일 보내기</span>
                    </button>
                  </form>
                ) : (
                  <>
                    {/* Mode Switcher Tabs (LOGIN / SIGNUP) */}
                    <div
                      role="tablist"
                      aria-label="인증 모드 선택"
                      className="grid grid-cols-2 rounded-2xl border border-[#D5DDE5] bg-[#EFF4F2] p-1"
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={mode === "LOGIN"}
                        disabled={isSubmitting}
                        onClick={() => handleSwitchMode("LOGIN")}
                        className={`flex h-10 items-center justify-center gap-1.5 rounded-xl text-xs font-extrabold transition ${
                          mode === "LOGIN"
                            ? "border border-[#D5DDE5] bg-[#FFFFFF] text-[#0F172A] shadow-sm"
                            : "text-[#475569] hover:text-[#0F172A]"
                        }`}
                      >
                        <LogIn className="h-3.5 w-3.5 text-[#00985F]" />
                        <span>로그인</span>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={mode === "SIGNUP"}
                        disabled={isSubmitting}
                        onClick={() => handleSwitchMode("SIGNUP")}
                        className={`flex h-10 items-center justify-center gap-1.5 rounded-xl text-xs font-extrabold transition ${
                          mode === "SIGNUP"
                            ? "border border-[#D5DDE5] bg-[#FFFFFF] text-[#0F172A] shadow-sm"
                            : "text-[#475569] hover:text-[#0F172A]"
                        }`}
                      >
                        <UserPlus className="h-3.5 w-3.5 text-[#00985F]" />
                        <span>회원가입</span>
                      </button>
                    </div>

                    {isSupabaseMode && (
                      <>
                        <GoogleButton
                          disabled={isSubmitting}
                          onClick={() => void handleGoogleSignIn()}
                        />
                        <div className="flex items-center gap-3 text-[12px] font-semibold text-[#475569]">
                          <span className="h-px flex-1 bg-[#D5DDE5]" />
                          <span>또는 이메일로 {mode === "LOGIN" ? "로그인" : "가입"}</span>
                          <span className="h-px flex-1 bg-[#D5DDE5]" />
                        </div>
                      </>
                    )}

                    {/* Login / Signup Form (Supports Enter key submit) */}
                    <form
                      onSubmit={handleSubmitForm}
                      className="space-y-3.5"
                      noValidate
                    >
                      {/* 1. User ID / Email Field */}
                      <div>
                        <div className="mb-1.5 flex items-center justify-between">
                          <label
                            htmlFor="auth-user-id"
                            className="text-xs font-extrabold text-[#0F172A]"
                          >
                            {isSupabaseMode ? "이메일" : "아이디"}
                          </label>
                          {mode === "SIGNUP" ? (
                            <span
                              className={`text-[12px] font-semibold ${
                                trimmedId.length === 0
                                  ? "text-[#475569]"
                                  : isIdValid
                                  ? "text-[#007A4D]"
                                  : "text-[#BE123C]"
                              }`}
                            >
                              {isSupabaseMode
                                ? trimmedId.length === 0
                                  ? "로그인에 사용할 이메일 입력"
                                  : isEmailValid
                                  ? "사용 가능한 이메일 형식입니다"
                                  : "올바른 이메일 형식을 입력해주세요"
                                : trimmedId.length === 0
                                ? "3~20자 이내 · 공백 불가"
                                : hasIdSpace
                                ? "공백은 사용할 수 없습니다"
                                : isIdLengthValid
                                ? "사용 가능한 아이디 형식입니다"
                                : `현재 ${trimmedId.length}자 (3~20자 필요)`}
                            </span>
                          ) : (
                            trimmedId.length > 0 && (
                              <span className="text-[12px] font-medium text-[#007A4D]">
                                입력됨
                              </span>
                            )
                          )}
                        </div>
                        <div className="relative">
                          <User
                            className={`absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 transition-colors ${
                              trimmedId.length > 0
                                ? "text-[#00985F]"
                                : "text-[#475569]"
                            }`}
                          />
                          <input
                            id="auth-user-id"
                            type={isSupabaseMode ? "email" : "text"}
                            autoComplete={isSupabaseMode ? "email" : "username"}
                            disabled={isSubmitting}
                            value={userId}
                            onChange={(e) => {
                              setUserId(e.target.value);
                              if (errorMsg) setErrorMsg(null);
                            }}
                            placeholder={
                              isSupabaseMode
                                ? "name@example.com"
                                : mode === "SIGNUP"
                                ? "아이디 입력 (3~20자, 공백 제외)"
                                : "등록된 아이디를 입력하세요"
                            }
                            className={INPUT_CLASS}
                          />
                          {mode === "SIGNUP" && isIdValid && (
                            <CheckCircle2 className="absolute right-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#00985F]" />
                          )}
                        </div>
                      </div>

                      {/* 2. Nickname Field (SIGNUP only) */}
                      {mode === "SIGNUP" && (
                        <div>
                          <div className="mb-1.5 flex items-center justify-between">
                            <label
                              htmlFor="auth-user-nickname"
                              className="text-xs font-extrabold text-[#0F172A]"
                            >
                              닉네임{" "}
                              <span className="font-semibold text-[#475569]">
                                (선택 입력)
                              </span>
                            </label>
                            <span className="text-[12px] font-medium text-[#475569]">
                              미입력 시 아이디로 자동 설정
                            </span>
                          </div>
                          <div className="relative">
                            <Smile
                              className={`absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 transition-colors ${
                                nickname.trim().length > 0
                                  ? "text-[#00985F]"
                                  : "text-[#475569]"
                              }`}
                            />
                            <input
                              id="auth-user-nickname"
                              type="text"
                              autoComplete="nickname"
                              disabled={isSubmitting}
                              value={nickname}
                              onChange={(e) => {
                                setNickname(e.target.value);
                                if (errorMsg) setErrorMsg(null);
                              }}
                              placeholder={
                                trimmedId
                                  ? `미입력 시 '${trimmedId}'(으)로 표시됩니다`
                                  : "표시될 닉네임을 입력하세요 (선택)"
                              }
                              className={INPUT_CLASS}
                            />
                          </div>
                        </div>
                      )}

                      {/* 3. Password Field */}
                      <div>
                        <div className="mb-1.5 flex items-center justify-between">
                          <label
                            htmlFor="auth-user-pw"
                            className="text-xs font-extrabold text-[#0F172A]"
                          >
                            비밀번호
                          </label>
                          {mode === "SIGNUP" ? (
                            <span
                              className={`text-[12px] font-semibold ${
                                password.length === 0
                                  ? "text-[#475569]"
                                  : isPasswordLengthValid
                                  ? "text-[#007A4D]"
                                  : "text-[#BE123C]"
                              }`}
                            >
                              {password.length === 0
                                ? `최소 ${minPasswordLength}자 이상 입력`
                                : isPasswordLengthValid
                                ? "사용 가능한 비밀번호입니다"
                                : `최소 ${minPasswordLength}자 이상 입력해주세요`}
                            </span>
                          ) : (
                            isSupabaseMode && (
                              <button
                                type="button"
                                onClick={() => handleSwitchMode("FORGOT_PASSWORD")}
                                disabled={isSubmitting}
                                className="text-[12px] font-bold text-[#007A4D] transition hover:text-[#00985F] hover:underline"
                              >
                                비밀번호를 잊어버렸나요?
                              </button>
                            )
                          )}
                        </div>
                        <div className="relative">
                          <Lock
                            className={`absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 transition-colors ${
                              password.length > 0
                                ? "text-[#00985F]"
                                : "text-[#475569]"
                            }`}
                          />
                          <input
                            id="auth-user-pw"
                            type={showPassword ? "text" : "password"}
                            autoComplete={
                              mode === "LOGIN" ? "current-password" : "new-password"
                            }
                            disabled={isSubmitting}
                            value={password}
                            onChange={(e) => {
                              setPassword(e.target.value);
                              if (errorMsg) setErrorMsg(null);
                            }}
                            placeholder={
                              mode === "SIGNUP"
                                ? `비밀번호를 입력하세요 (최소 ${minPasswordLength}자 이상)`
                                : "비밀번호를 입력하세요"
                            }
                            className={INPUT_CLASS}
                          />
                          <button
                            type="button"
                            onClick={() => setShowPassword((prev) => !prev)}
                            aria-label={
                              showPassword ? "비밀번호 숨기기" : "비밀번호 보기"
                            }
                            className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1 text-[#475569] transition hover:bg-[#EFF4F2] hover:text-[#0F172A]"
                          >
                            {showPassword ? (
                              <EyeOff className="h-4 w-4" />
                            ) : (
                              <Eye className="h-4 w-4" />
                            )}
                          </button>
                        </div>
                      </div>

                      {/* 4. Confirm Password Field (SIGNUP only, with real-time match feedback) */}
                      {mode === "SIGNUP" && (
                        <div>
                          <div className="mb-1.5 flex items-center justify-between">
                            <label
                              htmlFor="auth-user-pw-confirm"
                              className="text-xs font-extrabold text-[#0F172A]"
                            >
                              비밀번호 확인
                            </label>
                            <span
                              className={`text-[12px] font-semibold ${
                                !hasConfirmInput
                                  ? "text-[#475569]"
                                  : isPasswordMatch
                                  ? "text-[#007A4D]"
                                  : "text-[#BE123C]"
                              }`}
                            >
                              {!hasConfirmInput
                                ? "동일한 비밀번호 재입력"
                                : isPasswordMatch
                                ? "비밀번호가 일치합니다"
                                : "비밀번호가 일치하지 않습니다"}
                            </span>
                          </div>
                          <div className="relative">
                            <Lock
                              className={`absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 transition-colors ${
                                isPasswordMatch
                                  ? "text-[#00985F]"
                                  : hasConfirmInput
                                  ? "text-[#E11D48]"
                                  : "text-[#475569]"
                              }`}
                            />
                            <input
                              id="auth-user-pw-confirm"
                              type={showConfirmPassword ? "text" : "password"}
                              autoComplete="new-password"
                              disabled={isSubmitting}
                              value={confirmPassword}
                              onChange={(e) => {
                                setConfirmPassword(e.target.value);
                                if (errorMsg) setErrorMsg(null);
                              }}
                              placeholder="비밀번호를 한 번 더 입력하세요"
                              className={`${INPUT_CLASS} ${
                                !hasConfirmInput
                                  ? ""
                                  : isPasswordMatch
                                  ? "border-[#00985F]"
                                  : "border-[#FDA4AF] focus:border-[#E11D48] focus:ring-[#E11D48]/15"
                              }`}
                            />
                            <button
                              type="button"
                              onClick={() => setShowConfirmPassword((prev) => !prev)}
                              aria-label={
                                showConfirmPassword
                                  ? "비밀번호 확인 숨기기"
                                  : "비밀번호 확인 보기"
                              }
                              className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1 text-[#475569] transition hover:bg-[#EFF4F2] hover:text-[#0F172A]"
                            >
                              {showConfirmPassword ? (
                                <EyeOff className="h-4 w-4" />
                              ) : (
                                <Eye className="h-4 w-4" />
                              )}
                            </button>
                          </div>
                        </div>
                      )}

                      {/* 5. Welcome Bonus Card (SIGNUP only) */}
                      {mode === "SIGNUP" && (
                        <div className="rounded-2xl border border-[#6EE7B7] bg-[#ECFDF5] p-3.5">
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#00985F] text-white">
                                <Coins className="h-4 w-4" />
                              </div>
                              <div>
                                <span className="block text-[12px] font-bold text-[#007A4D]">
                                  신규 계좌 개설 웰컴 시드머니
                                </span>
                                <span className="font-mono text-sm font-black text-[#007A4D]">
                                  +100,000 PT 즉시 지급
                                </span>
                              </div>
                            </div>
                            <span className="rounded-lg border border-[#6EE7B7] bg-[#FFFFFF] px-2 py-1 text-[12px] font-extrabold text-[#007A4D]">
                              무료 지급
                            </span>
                          </div>
                          <div className="mt-2.5 flex items-center gap-1.5 border-t border-[#6EE7B7] pt-2 text-[12px] text-[#475569]">
                            <Info className="h-3.5 w-3.5 shrink-0 text-[#00985F]" />
                            <span>
                              <strong>PT</strong>는 실제 화폐가 아닌 서비스 내 가상 투자 포인트입니다.
                            </span>
                          </div>
                        </div>
                      )}

                      {infoMsg && <FeedbackBanner tone="info" text={infoMsg} />}
                      {errorMsg && <FeedbackBanner tone="error" text={errorMsg} />}

                      {isSupabaseMode && unconfirmedEmail && (
                        <button
                          type="button"
                          onClick={() => void handleResendConfirmation()}
                          disabled={isSubmitting}
                          className={SECONDARY_BUTTON_CLASS}
                        >
                          <Mail className="h-4 w-4 text-[#00985F]" />
                          <span>인증 메일 다시 보내기</span>
                        </button>
                      )}

                      {/* Primary Submit Action Button */}
                      <button
                        type="submit"
                        disabled={isSubmitting}
                        className={PRIMARY_BUTTON_CLASS}
                      >
                        {isSubmitting ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" />
                            <span>
                              {mode === "LOGIN"
                                ? "로그인 확인 중..."
                                : "계정 생성 및 시드머니 지급 중..."}
                            </span>
                          </>
                        ) : mode === "LOGIN" ? (
                          <>
                            <LogIn className="h-4 w-4" />
                            <span>로그인</span>
                          </>
                        ) : (
                          <>
                            <UserPlus className="h-4 w-4" />
                            <span>회원가입 및 100,000 PT 받기</span>
                          </>
                        )}
                      </button>
                    </form>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}

type AccountAction = "email" | "password" | "link" | "unlink" | "logout";

interface SectionFeedback {
  section: "email" | "password" | "google";
  tone: "info" | "error";
  text: string;
}

interface IdentityState {
  status: "loading" | "ready" | "error";
  identities: UserIdentity[];
}

interface AccountSettingsPanelProps {
  user: UserSession;
  onClose: () => void;
  onBusyChange: (busy: boolean) => void;
  onSignOut: () => Promise<void>;
  onSessionChanged: () => Promise<unknown>;
}

/**
 * Supabase account settings for a signed-in user: email change, password
 * change, and Google identity link management. Async results are applied only
 * while the same account is still signed in.
 */
function AccountSettingsPanel({
  user,
  onClose,
  onBusyChange,
  onSignOut,
  onSessionChanged,
}: AccountSettingsPanelProps) {
  const [pendingAction, setPendingAction] = useState<AccountAction | null>(null);
  const [feedback, setFeedback] = useState<SectionFeedback | null>(null);
  const [newEmail, setNewEmail] = useState<string>("");
  const [newPassword, setNewPassword] = useState<string>("");
  const [newPasswordConfirm, setNewPasswordConfirm] = useState<string>("");
  const [identityState, setIdentityState] = useState<IdentityState>({
    status: "loading",
    identities: [],
  });
  const [identityReloadToken, setIdentityReloadToken] = useState<number>(0);

  useEffect(() => {
    onBusyChange(pendingAction !== null);
  }, [pendingAction, onBusyChange]);

  useEffect(() => () => onBusyChange(false), [onBusyChange]);

  useEffect(() => {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setIdentityState({ status: "error", identities: [] });
      return;
    }
    let cancelled = false;
    setIdentityState((prev) => ({ ...prev, status: "loading" }));
    void supabase.auth
      .getUserIdentities()
      .then(({ data, error }) => {
        if (cancelled) return;
        setIdentityState(
          error || !data
            ? { status: "error", identities: [] }
            : { status: "ready", identities: data.identities }
        );
      })
      .catch(() => {
        if (!cancelled) setIdentityState({ status: "error", identities: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [user.id, identityReloadToken]);

  /** True while the account that started an action is still the signed-in one. */
  const isSameAccount = (startedForUserId: string) =>
    useTradeStore.getState().user?.id === startedForUserId;

  const googleIdentity = identityState.identities.find(
    (identity) => identity.provider === "google"
  );
  const canUnlinkGoogle = identityState.identities.length >= 2;
  const trimmedNewEmail = newEmail.trim().toLowerCase();
  const isNewEmailValid = EMAIL_PATTERN.test(trimmedNewEmail);

  const runAction = async (
    action: AccountAction,
    section: SectionFeedback["section"],
    fn: (startedForUserId: string) => Promise<string | null>
  ) => {
    if (pendingAction) return;
    const startedForUserId = user.id;
    setPendingAction(action);
    setFeedback(null);
    try {
      const successText = await fn(startedForUserId);
      if (successText && isSameAccount(startedForUserId)) {
        setFeedback({ section, tone: "info", text: successText });
      }
    } catch (err: unknown) {
      if (isSameAccount(startedForUserId)) {
        setFeedback({
          section,
          tone: "error",
          text: describeAuthError(err, "요청 처리 중 오류가 발생했습니다."),
        });
      }
    } finally {
      setPendingAction(null);
    }
  };

  const requireClient = () => {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) throw new Error("현재 로그인 서비스를 사용할 수 없습니다.");
    return supabase;
  };

  const handleEmailChange = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isNewEmailValid) {
      setFeedback({
        section: "email",
        tone: "error",
        text: "올바른 이메일 형식을 입력해주세요.",
      });
      return;
    }
    if (trimmedNewEmail === user.email?.toLowerCase()) {
      setFeedback({
        section: "email",
        tone: "error",
        text: "현재 사용 중인 이메일과 다른 주소를 입력해주세요.",
      });
      return;
    }
    void runAction("email", "email", async (startedForUserId) => {
      const { error } = await requireClient().auth.updateUser(
        { email: trimmedNewEmail },
        { emailRedirectTo: buildAuthCallbackUrl("/") }
      );
      if (error) throw new Error(error.message);
      if (!isSameAccount(startedForUserId)) return null;
      setNewEmail("");
      await onSessionChanged();
      return "확인 메일을 보냈습니다. 메일의 링크를 눌러야 이메일 변경이 완료됩니다.";
    });
  };

  const handlePasswordChange = (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < SUPABASE_MIN_PASSWORD_LENGTH) {
      setFeedback({
        section: "password",
        tone: "error",
        text: `비밀번호는 최소 ${SUPABASE_MIN_PASSWORD_LENGTH}자 이상으로 입력해주세요.`,
      });
      return;
    }
    if (newPassword !== newPasswordConfirm) {
      setFeedback({
        section: "password",
        tone: "error",
        text: "비밀번호와 비밀번호 확인이 일치하지 않습니다.",
      });
      return;
    }
    void runAction("password", "password", async (startedForUserId) => {
      const { error } = await requireClient().auth.updateUser({
        password: newPassword,
      });
      if (error) throw new Error(error.message);
      if (!isSameAccount(startedForUserId)) return null;
      setNewPassword("");
      setNewPasswordConfirm("");
      return "비밀번호가 변경되었습니다.";
    });
  };

  const handleLinkGoogle = () => {
    void runAction("link", "google", async () => {
      const { error } = await requireClient().auth.linkIdentity({
        provider: "google",
        options: { redirectTo: buildAuthCallbackUrl("/") },
      });
      if (error) throw new Error(error.message);
      // On success the browser leaves for Google.
      return null;
    });
  };

  const handleUnlinkGoogle = () => {
    if (!googleIdentity || !canUnlinkGoogle) return;
    void runAction("unlink", "google", async (startedForUserId) => {
      const { error } = await requireClient().auth.unlinkIdentity(googleIdentity);
      if (error) throw new Error(error.message);
      if (!isSameAccount(startedForUserId)) return null;
      setIdentityReloadToken((prev) => prev + 1);
      return "Google 계정 연결을 해제했습니다.";
    });
  };

  const sectionFeedback = (section: SectionFeedback["section"]) =>
    feedback && feedback.section === section ? (
      <FeedbackBanner tone={feedback.tone} text={feedback.text} />
    ) : null;

  const isBusy = pendingAction !== null;

  return (
    <div className="space-y-4">
      {/* Profile summary + logout */}
      <div className="flex items-center justify-between gap-2 rounded-2xl border border-[#D5DDE5] bg-[#F6F8F7] px-3.5 py-3">
        <div className="min-w-0">
          <span className="block text-[12px] font-medium text-[#475569]">
            현재 접속 중인 계정
          </span>
          <p className="mt-0.5 truncate text-[14px] font-extrabold text-[#0F172A]">
            {user.name}
          </p>
          <p className="truncate font-mono text-[12px] text-[#475569]">
            {user.email ?? "이메일 정보 없음"}
          </p>
        </div>
        <button
          type="button"
          disabled={isBusy}
          onClick={() => {
            void runAction("logout", "email", async () => {
              await onSignOut();
              return null;
            });
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 py-1.5 text-[12px] font-bold text-[#475569] transition hover:border-[#FDA4AF] hover:bg-[#FFF1F2] hover:text-[#BE123C] active:scale-95 disabled:opacity-60"
        >
          <LogOut className="h-3.5 w-3.5" />
          <span>로그아웃</span>
        </button>
      </div>

      <LeagueLinkCard userId={user.id} onNavigate={onClose} />

      {/* Email change */}
      <form
        onSubmit={handleEmailChange}
        className="space-y-2.5 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-3.5"
        noValidate
      >
        <h3 className="flex items-center gap-1.5 text-[13px] font-extrabold text-[#0F172A]">
          <Mail className="h-4 w-4 text-[#00985F]" />
          이메일 변경
        </h3>
        <div className="relative">
          <Mail className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#475569]" />
          <input
            type="email"
            autoComplete="email"
            aria-label="새 이메일"
            disabled={isBusy}
            value={newEmail}
            onChange={(e) => setNewEmail(e.target.value)}
            placeholder="새 이메일 주소"
            className={INPUT_CLASS}
          />
        </div>
        {sectionFeedback("email")}
        <button
          type="submit"
          disabled={isBusy || trimmedNewEmail.length === 0}
          className={SECONDARY_BUTTON_CLASS}
        >
          {pendingAction === "email" && <Loader2 className="h-4 w-4 animate-spin" />}
          <span>확인 메일 받기</span>
        </button>
      </form>

      {/* Password change */}
      <form
        onSubmit={handlePasswordChange}
        className="space-y-2.5 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-3.5"
        noValidate
      >
        <h3 className="flex items-center gap-1.5 text-[13px] font-extrabold text-[#0F172A]">
          <KeyRound className="h-4 w-4 text-[#00985F]" />
          비밀번호 변경
        </h3>
        <div className="relative">
          <Lock className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#475569]" />
          <input
            type="password"
            autoComplete="new-password"
            aria-label="새 비밀번호"
            disabled={isBusy}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder={`새 비밀번호 (최소 ${SUPABASE_MIN_PASSWORD_LENGTH}자)`}
            className={INPUT_CLASS}
          />
        </div>
        <div className="relative">
          <Lock className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#475569]" />
          <input
            type="password"
            autoComplete="new-password"
            aria-label="새 비밀번호 확인"
            disabled={isBusy}
            value={newPasswordConfirm}
            onChange={(e) => setNewPasswordConfirm(e.target.value)}
            placeholder="새 비밀번호 확인"
            className={INPUT_CLASS}
          />
        </div>
        {sectionFeedback("password")}
        <button
          type="submit"
          disabled={isBusy || newPassword.length === 0}
          className={SECONDARY_BUTTON_CLASS}
        >
          {pendingAction === "password" && (
            <Loader2 className="h-4 w-4 animate-spin" />
          )}
          <span>비밀번호 변경</span>
        </button>
      </form>

      {/* Google identity link management */}
      <div className="space-y-2.5 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-3.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 text-[13px] font-extrabold text-[#0F172A]">
            <Link2 className="h-4 w-4 text-[#00985F]" />
            Google 계정 연동
          </h3>
          <span
            className={`rounded-md border px-1.5 py-0.5 text-[12px] font-extrabold ${
              googleIdentity
                ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
                : "border-[#D5DDE5] bg-[#EFF4F2] text-[#475569]"
            }`}
          >
            {identityState.status === "loading"
              ? "확인 중"
              : googleIdentity
              ? "연결됨"
              : "미연결"}
          </span>
        </div>

        {identityState.status === "error" && (
          <FeedbackBanner
            tone="error"
            text="연동 상태를 불러오지 못했습니다. 잠시 후 다시 열어주세요."
          />
        )}

        {identityState.status === "ready" &&
          (googleIdentity ? (
            <>
              {typeof googleIdentity.identity_data?.email === "string" && (
                <p className="truncate font-mono text-[12px] text-[#475569]">
                  {googleIdentity.identity_data.email}
                </p>
              )}
              <button
                type="button"
                disabled={isBusy || !canUnlinkGoogle}
                onClick={handleUnlinkGoogle}
                className="flex h-11 w-full items-center justify-center gap-2 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] text-[13px] font-extrabold text-[#BE123C] transition hover:border-[#FDA4AF] hover:bg-[#FFF1F2] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {pendingAction === "unlink" && (
                  <Loader2 className="h-4 w-4 animate-spin" />
                )}
                <span>연결 해제</span>
              </button>
              {!canUnlinkGoogle && (
                <p className="text-[12px] font-semibold text-[#475569]">
                  로그인 수단이 1개뿐이라 해제할 수 없습니다
                </p>
              )}
            </>
          ) : (
            <button
              type="button"
              disabled={isBusy}
              onClick={handleLinkGoogle}
              className={SECONDARY_BUTTON_CLASS}
            >
              {pendingAction === "link" ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <span
                  aria-hidden="true"
                  className="flex h-5 w-5 items-center justify-center rounded-full border border-[#D5DDE5] text-[12px] font-black text-[#0F172A]"
                >
                  G
                </span>
              )}
              <span>Google 계정 연결</span>
            </button>
          ))}

        {sectionFeedback("google")}
      </div>
    </div>
  );
}
