"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  CheckCircle2,
  Coins,
  Globe,
  Loader2,
  Lock,
  LogIn,
  Trophy,
  Users,
} from "lucide-react";
import LeaguePageShell, {
  useLeagueShellAuth,
} from "@/components/leagues/LeaguePageShell";
import {
  formatCompetitionLabels,
  formatLeagueDateTime,
  getLeagueStatusMeta,
} from "@/components/leagues/leagueUiHelpers";
import { useTradeStore } from "@/store/useTradeStore";
import {
  deriveLeagueStatus,
  normalizeInviteCode,
  type LeagueInvitePreview,
} from "@/lib/leagues";

const INVALID_INVITE_MESSAGE = "유효하지 않거나 존재하지 않는 초대 코드입니다.";

function InviteJoinContent({ normalizedCode }: { normalizedCode: string }) {
  const router = useRouter();
  const { openAuthModal } = useLeagueShellAuth();

  const user = useTradeStore((s) => s.user);
  const activateWallet = useTradeStore((s) => s.activateWallet);
  const setActiveTab = useTradeStore((s) => s.setActiveTab);
  const hydrateMyLeaguesFromServer = useTradeStore(
    (s) => s.hydrateMyLeaguesFromServer
  );

  const [mounted, setMounted] = useState(false);
  const [preview, setPreview] = useState<LeagueInvitePreview | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [isJoining, setIsJoining] = useState(false);
  const [isActivating, setIsActivating] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const loadPreview = useCallback(async () => {
    if (!normalizedCode) {
      setPreview(null);
      setErrorMsg(INVALID_INVITE_MESSAGE);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    setErrorMsg(null);
    setJoinError(null);
    try {
      const query = user?.id
        ? `?userId=${encodeURIComponent(user.id)}`
        : "";
      const res = await fetch(
        `/api/leagues/invite/${encodeURIComponent(normalizedCode)}${query}`,
        { cache: "no-store" }
      );
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        league?: LeagueInvitePreview;
        message?: string;
      } | null;

      if (res.status === 400 || res.status === 404) {
        setPreview(null);
        setErrorMsg(INVALID_INVITE_MESSAGE);
        return;
      }
      if (!res.ok || !data?.success || !data.league) {
        setPreview(null);
        setErrorMsg(data?.message ?? "초대 정보를 불러오지 못했습니다.");
        return;
      }
      setPreview(data.league);
    } catch {
      setPreview(null);
      setErrorMsg("네트워크 오류로 초대 정보를 불러오지 못했습니다.");
    } finally {
      setIsLoading(false);
    }
  }, [normalizedCode, user?.id]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  const handleJoin = async () => {
    if (!preview || !user || isJoining) return;
    setJoinError(null);
    setIsJoining(true);
    try {
      const res = await fetch("/api/leagues/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: user.id,
          nickname: user.name,
          inviteCode: preview.inviteCode,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        message?: string;
        league?: { id?: string };
      } | null;

      if (!res.ok || !data?.success) {
        setJoinError(data?.message ?? "리그에 참여하지 못했습니다.");
        return;
      }

      await hydrateMyLeaguesFromServer();
      router.push(`/leagues/${preview.id}`);
    } catch {
      setJoinError("네트워크 오류로 참여 요청을 처리하지 못했습니다.");
    } finally {
      setIsJoining(false);
    }
  };

  const handleTradeWithWallet = async () => {
    if (!preview?.walletId || isActivating) return;
    setIsActivating(true);
    try {
      await activateWallet(preview.walletId);
      setActiveTab("MATCHES");
      router.push("/");
    } finally {
      setIsActivating(false);
    }
  };

  if (isLoading) {
    return (
      <div className="mx-auto flex max-w-lg items-center justify-center gap-2 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] py-16 text-[14px] font-bold text-[#475569]">
        <Loader2 className="h-5 w-5 animate-spin text-[#00985F]" aria-hidden="true" />
        <span>초대 정보를 확인하는 중...</span>
      </div>
    );
  }

  if (errorMsg || !preview) {
    return (
      <div className="mx-auto max-w-lg space-y-4 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-6 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]">
          <AlertCircle className="h-5 w-5" aria-hidden="true" />
        </div>
        <div className="space-y-1">
          <h1 className="text-[18px] font-black text-[#0F172A]">
            초대 링크를 확인할 수 없습니다
          </h1>
          <p className="text-[13px] font-medium text-[#475569]">
            {errorMsg ?? INVALID_INVITE_MESSAGE}
          </p>
        </div>
        <div className="pt-2">
          <Link
            href="/leagues"
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl bg-[#00985F] px-4 text-[13px] font-extrabold text-white transition hover:bg-[#007A4D]"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>친구 리그 목록으로</span>
          </Link>
        </div>
      </div>
    );
  }

  const nowMs = mounted ? Date.now() : 0;
  const status = nowMs ? deriveLeagueStatus(preview, nowMs) : preview.status;
  const statusMeta = getLeagueStatusMeta(status);
  const compLabels = formatCompetitionLabels(preview.competitionScope);
  const joinDeadlineMs = Date.parse(preview.joinDeadline);
  const isDeadlinePassed =
    Boolean(nowMs) &&
    Number.isFinite(joinDeadlineMs) &&
    nowMs >= joinDeadlineMs;
  const isFull = preview.memberCount >= preview.maxMembers;

  const resolveCannotJoinReason = (): string => {
    if (status === "ENDED") return "이미 종료된 리그입니다.";
    if (isDeadlinePassed) return "참여 마감 시각이 지나 참여할 수 없습니다.";
    if (isFull) return "정원이 가득 차서 참여할 수 없습니다.";
    return "현재 이 리그에 참여할 수 없습니다. (최대 참여 가능 리그 수 초과 등)";
  };

  return (
    <div className="mx-auto max-w-xl space-y-4">
      <div>
        <Link
          href="/leagues"
          className="inline-flex items-center gap-1.5 text-[13px] font-extrabold text-[#475569] transition hover:text-[#007A4D]"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>친구 리그 목록</span>
        </Link>
      </div>

      <section className="space-y-5 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-5 sm:p-6">
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-md border border-[#6EE7B7] bg-[#ECFDF5] px-2 py-0.5 text-[12px] font-extrabold text-[#007A4D]">
              <Trophy className="h-3.5 w-3.5" aria-hidden="true" />
              리그 초대장
            </span>
            <span
              className={`rounded-md border px-2 py-0.5 text-[12px] font-extrabold ${statusMeta.className}`}
            >
              {statusMeta.label}
            </span>
            <span className="inline-flex items-center gap-1 rounded-md border border-[#D5DDE5] bg-[#EFF4F2] px-2 py-0.5 text-[12px] font-bold text-[#475569]">
              {preview.visibility === "private" ? (
                <Lock className="h-3 w-3" aria-hidden="true" />
              ) : (
                <Globe className="h-3 w-3" aria-hidden="true" />
              )}
              {preview.visibility === "private" ? "비공개" : "공개"}
            </span>
            <span className="rounded-md border border-[#D5DDE5] bg-[#F6F8F7] px-2 py-0.5 font-mono text-[12px] font-black tracking-[0.12em] text-[#0F172A] tabular-nums">
              {preview.inviteCode}
            </span>
          </div>

          <h1 className="break-words text-[22px] font-black tracking-[-0.03em] text-[#0F172A]">
            {preview.name}
          </h1>
          <p className="text-[13px] font-medium text-[#475569]">
            참여하면 이 리그에서만 사용하는 100,000P 전용 지갑이 자동으로 지급됩니다.
          </p>
        </div>

        {/* Metadata Grid */}
        <div className="grid grid-cols-2 gap-2.5">
          <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-3">
            <span className="flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
              <Coins className="h-3.5 w-3.5 text-[#00985F]" aria-hidden="true" />
              시작 잔액
            </span>
            <p className="mt-1 font-mono text-[15px] font-black text-[#0F172A] tabular-nums">
              {preview.startingBalance.toLocaleString()} P
            </p>
          </div>

          <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-3">
            <span className="flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
              <Users className="h-3.5 w-3.5 text-[#00985F]" aria-hidden="true" />
              참여 인원
            </span>
            <p className="mt-1 font-mono text-[15px] font-black text-[#0F172A] tabular-nums">
              {preview.memberCount} / {preview.maxMembers}명
            </p>
          </div>

          <div className="col-span-2 rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-3">
            <span className="flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
              <Calendar className="h-3.5 w-3.5 text-[#00985F]" aria-hidden="true" />
              리그 기간 및 참여 마감
            </span>
            <p className="mt-1 text-[13px] font-extrabold text-[#0F172A] tabular-nums">
              {formatLeagueDateTime(preview.startsAt)} ~{" "}
              {formatLeagueDateTime(preview.endsAt)}
            </p>
            <p className="mt-0.5 text-[12px] font-semibold text-[#475569] tabular-nums">
              참여 마감: {formatLeagueDateTime(preview.joinDeadline)}
            </p>
          </div>
        </div>

        {/* Competition scope */}
        <div className="space-y-1.5">
          <span className="block text-[12px] font-extrabold text-[#475569]">
            허용 대회
          </span>
          <div className="flex flex-wrap gap-1.5">
            {compLabels.map((label) => (
              <span
                key={label}
                className="rounded-lg border border-[#D5DDE5] bg-[#EFF4F2] px-2.5 py-1 text-[12px] font-bold text-[#0F172A]"
              >
                {label}
              </span>
            ))}
          </div>
        </div>

        {joinError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-[#FDA4AF] bg-[#FFF1F2] px-3.5 py-2.5 text-[13px] font-bold text-[#BE123C]"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{joinError}</span>
          </div>
        )}

        {/* Action area */}
        <div className="border-t border-[#EFF4F2] pt-4">
          {!mounted || !user ? (
            <div className="space-y-2.5">
              {(status === "ENDED" || isDeadlinePassed || isFull) && (
                <p className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3.5 py-2.5 text-[12px] font-bold text-[#475569]">
                  {resolveCannotJoinReason()}
                </p>
              )}
              <button
                type="button"
                onClick={() =>
                  openAuthModal(
                    `"${preview.name}" 리그에 참여하려면 먼저 로그인해주세요.`
                  )
                }
                className="flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#00985F] text-[14px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D] active:scale-[0.99]"
              >
                <LogIn className="h-4 w-4" aria-hidden="true" />
                <span>로그인 후 참여하기</span>
              </button>
            </div>
          ) : preview.isMember ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2 rounded-xl border border-[#6EE7B7] bg-[#ECFDF5] px-3.5 py-2.5 text-[13px] font-extrabold text-[#007A4D]">
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>이미 참여 중인 리그입니다.</span>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Link
                  href={`/leagues/${preview.id}`}
                  className="inline-flex h-11 items-center justify-center rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-4 text-[13px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:text-[#007A4D]"
                >
                  리그 상세 보기
                </Link>
                {preview.walletId && (
                  <button
                    type="button"
                    disabled={isActivating}
                    onClick={() => void handleTradeWithWallet()}
                    className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-[#00985F] px-4 text-[13px] font-extrabold text-white transition hover:bg-[#007A4D] disabled:opacity-60"
                  >
                    {isActivating && (
                      <Loader2
                        className="h-4 w-4 animate-spin"
                        aria-hidden="true"
                      />
                    )}
                    <span>이 리그 지갑으로 거래하기</span>
                  </button>
                )}
              </div>
            </div>
          ) : preview.isKicked ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-[#FDA4AF] bg-[#FFF1F2] px-3.5 py-3 text-[13px] font-bold text-[#BE123C]"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>강퇴된 리그에는 다시 참여할 수 없습니다.</span>
            </div>
          ) : preview.canJoin ? (
            <button
              type="button"
              disabled={isJoining}
              onClick={() => void handleJoin()}
              className="flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#00985F] text-[14px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isJoining && (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              )}
              <span>참여하기</span>
            </button>
          ) : (
            <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3.5 py-3 text-center text-[13px] font-bold text-[#475569]">
              {resolveCannotJoinReason()}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

export default function LeagueInviteJoinPage() {
  const params = useParams<{ code: string }>();
  const rawCode = typeof params?.code === "string" ? params.code : "";
  let decodedCode = rawCode;
  try {
    decodedCode = decodeURIComponent(rawCode);
  } catch {
    decodedCode = rawCode;
  }
  const normalizedCode = normalizeInviteCode(decodedCode);

  return (
    <LeaguePageShell
      redirectPath={
        normalizedCode ? `/leagues/join/${normalizedCode}` : "/leagues"
      }
    >
      <InviteJoinContent normalizedCode={normalizedCode} />
    </LeaguePageShell>
  );
}
