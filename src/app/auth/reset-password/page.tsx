"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
} from "lucide-react";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { translateSupabaseAuthError } from "@/lib/supabase/authHelpers";

const MIN_PASSWORD_LENGTH = 6;

type RecoveryStatus = "checking" | "ready" | "missing" | "unavailable";

/**
 * Password reset form reached from the recovery email via `/auth/callback`,
 * which has already exchanged the link for a session cookie. Without a live
 * session (expired or reused link) it explains the state and links home.
 */
export default function ResetPasswordPage() {
  const [status, setStatus] = useState<RecoveryStatus>("checking");
  const [password, setPassword] = useState<string>("");
  const [confirmPassword, setConfirmPassword] = useState<string>("");
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setStatus("unavailable");
      return;
    }

    let cancelled = false;
    void supabase.auth.getSession().then(({ data }) => {
      if (cancelled) return;
      setStatus((prev) =>
        prev === "ready" ? prev : data.session ? "ready" : "missing"
      );
    });

    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (cancelled) return;
      if (event === "PASSWORD_RECOVERY" && session) setStatus("ready");
      if (event === "SIGNED_OUT") setStatus("missing");
    });

    return () => {
      cancelled = true;
      data.subscription.unsubscribe();
    };
  }, []);

  const isLengthValid = password.length >= MIN_PASSWORD_LENGTH;
  const hasConfirmInput = confirmPassword.length > 0;
  const isMatch = hasConfirmInput && password === confirmPassword;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    if (!isLengthValid) {
      setErrorMsg(`비밀번호는 최소 ${MIN_PASSWORD_LENGTH}자 이상으로 입력해주세요.`);
      return;
    }
    if (!isMatch) {
      setErrorMsg("비밀번호와 비밀번호 확인이 일치하지 않습니다.");
      return;
    }
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setStatus("unavailable");
      return;
    }

    setIsSubmitting(true);
    setErrorMsg(null);
    try {
      const { error } = await supabase.auth.updateUser({ password });
      if (error) {
        setErrorMsg(translateSupabaseAuthError(error.message));
        setIsSubmitting(false);
        return;
      }
      // Full navigation so the home page re-reads the refreshed session cookie.
      window.location.assign("/?authNotice=password_updated");
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? translateSupabaseAuthError(err.message)
          : "비밀번호 변경 중 오류가 발생했습니다."
      );
      setIsSubmitting(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-[#F6F8F7] px-4 py-10">
      <div className="w-full max-w-[420px] rounded-3xl border border-[#D5DDE5] bg-[#FFFFFF] shadow-sm">
        <div className="flex items-center gap-3 border-b border-[#D5DDE5] px-6 pt-6 pb-5">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#00985F] text-base font-black tracking-tight text-white">
            PT
          </div>
          <div className="min-w-0">
            <h1 className="text-lg font-extrabold tracking-tight text-[#0F172A]">
              비밀번호 재설정
            </h1>
            <p className="mt-0.5 text-[12px] font-medium text-[#475569]">
              새 비밀번호를 입력하면 바로 적용됩니다.
            </p>
          </div>
        </div>

        <div className="space-y-4 px-6 py-5">
          {status === "checking" && (
            <div className="flex items-center gap-2 text-[13px] font-semibold text-[#475569]">
              <Loader2 className="h-4 w-4 animate-spin text-[#00985F]" />
              <span>재설정 링크를 확인하고 있습니다...</span>
            </div>
          )}

          {(status === "missing" || status === "unavailable") && (
            <>
              <div
                role="alert"
                className="flex items-start gap-2 rounded-2xl border border-[#FDA4AF] bg-[#FFF1F2] px-3.5 py-2.5 text-[13px] font-bold text-[#BE123C]"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>
                  {status === "unavailable"
                    ? "현재 로그인 서비스를 사용할 수 없습니다."
                    : "재설정 링크가 만료되었거나 이미 사용되었습니다. 로그인 창의 '비밀번호를 잊어버렸나요?'에서 메일을 다시 요청해주세요."}
                </span>
              </div>
              <Link
                href="/"
                className="flex h-12 w-full items-center justify-center rounded-2xl bg-[#00985F] text-sm font-extrabold text-white transition hover:bg-[#007A4D]"
              >
                홈으로 돌아가기
              </Link>
            </>
          )}

          {status === "ready" && (
            <form onSubmit={handleSubmit} className="space-y-3.5" noValidate>
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label
                    htmlFor="reset-new-password"
                    className="text-[13px] font-extrabold text-[#0F172A]"
                  >
                    새 비밀번호
                  </label>
                  <span
                    className={`text-[12px] font-semibold ${
                      password.length === 0
                        ? "text-[#475569]"
                        : isLengthValid
                        ? "text-[#007A4D]"
                        : "text-[#BE123C]"
                    }`}
                  >
                    {password.length === 0 || isLengthValid
                      ? `최소 ${MIN_PASSWORD_LENGTH}자 이상`
                      : `${MIN_PASSWORD_LENGTH - password.length}자 더 입력해주세요`}
                  </span>
                </div>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#475569]" />
                  <input
                    id="reset-new-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    disabled={isSubmitting}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    placeholder="새 비밀번호를 입력하세요"
                    className="h-12 w-full rounded-2xl border border-[#D5DDE5] bg-[#F6F8F7] pl-10 pr-10 text-sm font-semibold text-[#0F172A] placeholder:text-[13px] placeholder:font-normal placeholder:text-[#475569] transition focus:border-[#00985F] focus:bg-[#FFFFFF] focus:outline-none disabled:opacity-60"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? "비밀번호 숨기기" : "비밀번호 보기"}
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

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label
                    htmlFor="reset-confirm-password"
                    className="text-[13px] font-extrabold text-[#0F172A]"
                  >
                    새 비밀번호 확인
                  </label>
                  {hasConfirmInput && (
                    <span
                      className={`text-[12px] font-semibold ${
                        isMatch ? "text-[#007A4D]" : "text-[#BE123C]"
                      }`}
                    >
                      {isMatch ? "비밀번호가 일치합니다" : "비밀번호가 일치하지 않습니다"}
                    </span>
                  )}
                </div>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#475569]" />
                  <input
                    id="reset-confirm-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    disabled={isSubmitting}
                    value={confirmPassword}
                    onChange={(e) => {
                      setConfirmPassword(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    placeholder="새 비밀번호를 한 번 더 입력하세요"
                    className="h-12 w-full rounded-2xl border border-[#D5DDE5] bg-[#F6F8F7] pl-10 pr-4 text-sm font-semibold text-[#0F172A] placeholder:text-[13px] placeholder:font-normal placeholder:text-[#475569] transition focus:border-[#00985F] focus:bg-[#FFFFFF] focus:outline-none disabled:opacity-60"
                  />
                </div>
              </div>

              {errorMsg && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-2xl border border-[#FDA4AF] bg-[#FFF1F2] px-3.5 py-2.5 text-[13px] font-bold text-[#BE123C]"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={isSubmitting}
                className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-[#00985F] text-sm font-extrabold text-white transition hover:bg-[#007A4D] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isSubmitting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <KeyRound className="h-4 w-4" />
                )}
                <span>{isSubmitting ? "변경 중..." : "비밀번호 변경"}</span>
              </button>

              <Link
                href="/"
                className="block text-center text-[13px] font-bold text-[#475569] transition hover:text-[#0F172A]"
              >
                취소하고 홈으로
              </Link>
            </form>
          )}
        </div>
      </div>
    </main>
  );
}
