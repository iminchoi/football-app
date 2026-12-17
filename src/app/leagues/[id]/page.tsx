"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  Check,
  CheckCircle2,
  Coins,
  Copy,
  Globe,
  Link2,
  Loader2,
  Lock,
  LogIn,
  Trophy,
  UserMinus,
  Users,
  Wallet,
} from "lucide-react";
import LeaguePageShell, {
  useLeagueShellAuth,
} from "@/components/leagues/LeaguePageShell";
import LeagueLeaderboard from "@/components/leagues/LeagueLeaderboard";
import LeagueResultCard from "@/components/leagues/LeagueResultCard";
import {
  copyTextToClipboard,
  formatCompetitionLabels,
  formatLeagueDateTime,
  getLeagueStatusMeta,
  shouldPollLeagueDetail,
} from "@/components/leagues/leagueUiHelpers";
import { useTradeStore } from "@/store/useTradeStore";
import {
  LIVE_SCORE_REFRESH_MS,
  deriveLeagueStatus,
  type LeagueDetail,
} from "@/lib/leagues";

interface DetailErrorState {
  status: number;
  message: string;
}

/** Delay after `endsAt` before re-reading an open page, so the server finalizes first. */
const END_REFRESH_GRACE_MS = 2_000;
/** Largest delay `setTimeout` accepts (2^31 - 1 ms, about 24.8 days). */
const MAX_TIMEOUT_MS = 2_147_483_647;
const REFRESH_ERROR_MESSAGE =
  "순위를 갱신하지 못했습니다. 잠시 후 다시 시도해주세요.";

function LeagueDetailContent({ leagueId }: { leagueId: string }) {
  const router = useRouter();
  const { openAuthModal } = useLeagueShellAuth();

  const user = useTradeStore((s) => s.user);
  const activateWallet = useTradeStore((s) => s.activateWallet);
  const setActiveTab = useTradeStore((s) => s.setActiveTab);
  const hydrateMyLeaguesFromServer = useTradeStore(
    (s) => s.hydrateMyLeaguesFromServer
  );

  const [mounted, setMounted] = useState(false);
  const [origin, setOrigin] = useState("");
  const [league, setLeague] = useState<LeagueDetail | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorState, setErrorState] = useState<DetailErrorState | null>(null);

  // Silent refresh (polling, manual refresh) keeps the current view on screen.
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [isDocumentVisible, setIsDocumentVisible] = useState(true);
  const requestSeqRef = useRef(0);
  const silentInFlightRef = useRef(false);
  const lastLoadedAtRef = useRef(0);

  const [actionFeedback, setActionFeedback] = useState<{
    tone: "success" | "error";
    text: string;
  } | null>(null);
  const [isJoining, setIsJoining] = useState(false);
  const [isActivating, setIsActivating] = useState(false);

  // Copy button feedback (kept enabled during feedback + external live region)
  const [copiedTarget, setCopiedTarget] = useState<"code" | "link" | null>(null);
  const [liveStatusText, setLiveStatusText] = useState("");
  const copyTimerRef = useRef<number | null>(null);
  const copyRepeatToggleRef = useRef(false);

  // Inline kick confirmation
  const [confirmKickUserId, setConfirmKickUserId] = useState<string | null>(
    null
  );
  const [kickingUserId, setKickingUserId] = useState<string | null>(null);

  useEffect(() => {
    setMounted(true);
    setOrigin(window.location.origin);
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  /**
   * Load the league detail. A silent load keeps the current view (no spinner,
   * no error page) and only the latest request may apply its response.
   */
  const loadDetail = useCallback(async (options?: { silent?: boolean }) => {
    if (!leagueId) return;
    const silent = options?.silent === true;
    if (silent) {
      if (silentInFlightRef.current) return;
      silentInFlightRef.current = true;
      setIsRefreshing(true);
    } else {
      setIsLoading(true);
      setErrorState(null);
    }
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    try {
      const query = user?.id
        ? `?userId=${encodeURIComponent(user.id)}`
        : "";
      const res = await fetch(
        `/api/leagues/${encodeURIComponent(leagueId)}${query}`,
        { cache: "no-store" }
      );
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        league?: LeagueDetail;
        message?: string;
      } | null;
      if (seq !== requestSeqRef.current) return;

      if (!res.ok || !data?.success || !data.league) {
        if (silent) {
          setRefreshError(REFRESH_ERROR_MESSAGE);
          return;
        }
        setLeague(null);
        setErrorState({
          status: res.status,
          message:
            data?.message ??
            (res.status === 404
              ? "존재하지 않는 리그입니다."
              : res.status === 401
              ? "비공개 리그입니다. 로그인 후 확인해주세요."
              : res.status === 403
              ? "비공개 리그는 참여 중인 멤버만 볼 수 있습니다."
              : "리그 정보를 불러오지 못했습니다."),
        });
        return;
      }
      lastLoadedAtRef.current = Date.now();
      setRefreshError(null);
      setLeague(data.league);
    } catch {
      if (seq !== requestSeqRef.current) return;
      if (silent) {
        setRefreshError(REFRESH_ERROR_MESSAGE);
        return;
      }
      setLeague(null);
      setErrorState({
        status: 0,
        message: "네트워크 오류로 리그 정보를 불러오지 못했습니다.",
      });
    } finally {
      if (silent) silentInFlightRef.current = false;
      if (seq === requestSeqRef.current) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }, [leagueId, user?.id]);

  // Wait for mount: the hydration render reads the store's server snapshot
  // (no user yet), which would request a private league anonymously (401).
  useEffect(() => {
    if (!mounted) return;
    void loadDetail();
  }, [mounted, loadDetail]);

  useEffect(() => {
    const updateVisibility = () =>
      setIsDocumentVisible(document.visibilityState === "visible");
    updateVisibility();
    document.addEventListener("visibilitychange", updateVisibility);
    return () =>
      document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  // Live ranking: poll while a fixture is live and the tab is visible. The
  // server's `status` is used so a poll after `endsAt` returns the finalized view.
  const isPolling =
    league !== null &&
    shouldPollLeagueDetail({
      status: league.status,
      isFinalized: league.isFinalized,
      hasLiveMatch: league.hasLiveMatch,
      isDocumentVisible,
    });

  useEffect(() => {
    if (!isPolling) return;
    // Returning to a visible tab after a full interval refreshes right away.
    if (Date.now() - lastLoadedAtRef.current >= LIVE_SCORE_REFRESH_MS) {
      void loadDetail({ silent: true });
    }
    const timer = window.setInterval(() => {
      void loadDetail({ silent: true });
    }, LIVE_SCORE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [isPolling, loadDetail]);

  // A page left open across `endsAt` re-reads once, which finalizes the league
  // (lazy fallback) and swaps in the stored final ranking and result card.
  const isFinalized = league?.isFinalized ?? true;
  const endsAtMs = league ? Date.parse(league.endsAt) : Number.NaN;
  useEffect(() => {
    if (isFinalized || !Number.isFinite(endsAtMs)) return;
    const delay = Math.max(endsAtMs - Date.now() + END_REFRESH_GRACE_MS, 0);
    if (delay > MAX_TIMEOUT_MS) return;
    const timer = window.setTimeout(() => {
      void loadDetail({ silent: true });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [isFinalized, endsAtMs, loadDetail]);

  const handleCopy = async (target: "code" | "link", value: string) => {
    const ok = await copyTextToClipboard(value);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyRepeatToggleRef.current = !copyRepeatToggleRef.current;
    const suffix = copyRepeatToggleRef.current ? "\u00A0" : "";
    if (ok) {
      setCopiedTarget(target);
      setLiveStatusText(
        `${target === "code" ? "초대 코드가" : "초대 링크가"} 복사되었습니다${suffix}`
      );
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedTarget(null);
        copyTimerRef.current = null;
      }, 2000);
    } else {
      setLiveStatusText(`복사에 실패했습니다${suffix}`);
    }
  };

  const handleTradeWithLeagueWallet = async () => {
    if (!league?.myWalletId || isActivating) return;
    setIsActivating(true);
    try {
      await activateWallet(league.myWalletId);
      setActiveTab("MATCHES");
      router.push("/");
    } finally {
      setIsActivating(false);
    }
  };

  const handleJoin = async () => {
    if (!league) return;
    if (!user) {
      openAuthModal(`"${league.name}" 리그에 참여하려면 로그인이 필요합니다.`);
      return;
    }
    if (isJoining) return;
    setActionFeedback(null);
    setIsJoining(true);
    try {
      const res = await fetch("/api/leagues/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: user.id,
          nickname: user.name,
          leagueId: league.id,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        message?: string;
      } | null;

      if (!res.ok || !data?.success) {
        setActionFeedback({
          tone: "error",
          text: data?.message ?? "리그에 참여하지 못했습니다.",
        });
        return;
      }
      setActionFeedback({
        tone: "success",
        text: "리그에 참여했습니다! 전용 리그 지갑이 생성되었습니다.",
      });
      await Promise.all([loadDetail(), hydrateMyLeaguesFromServer()]);
    } catch {
      setActionFeedback({
        tone: "error",
        text: "네트워크 오류로 참여 요청을 처리하지 못했습니다.",
      });
    } finally {
      setIsJoining(false);
    }
  };

  const handleKickMember = async (targetUserId: string, nickname: string) => {
    if (!league || !user || kickingUserId) return;
    setActionFeedback(null);
    setKickingUserId(targetUserId);
    try {
      const res = await fetch(
        `/api/leagues/${encodeURIComponent(league.id)}/kick`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            userId: user.id,
            targetUserId,
          }),
        }
      );
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        message?: string;
      } | null;

      if (!res.ok || !data?.success) {
        setActionFeedback({
          tone: "error",
          text: data?.message ?? "멤버를 강퇴하지 못했습니다.",
        });
        return;
      }
      setConfirmKickUserId(null);
      setActionFeedback({
        tone: "success",
        text: `${nickname} 님을 리그에서 강퇴했습니다.`,
      });
      await Promise.all([loadDetail(), hydrateMyLeaguesFromServer()]);
    } catch {
      setActionFeedback({
        tone: "error",
        text: "네트워크 오류로 강퇴 요청을 처리하지 못했습니다.",
      });
    } finally {
      setKickingUserId(null);
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center gap-2 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] py-16 text-[14px] font-bold text-[#475569]">
        <Loader2 className="h-5 w-5 animate-spin text-[#00985F]" aria-hidden="true" />
        <span>리그 정보를 불러오는 중...</span>
      </div>
    );
  }

  if (errorState || !league) {
    const status = errorState?.status ?? 404;
    return (
      <div className="mx-auto max-w-lg space-y-4 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-6 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]">
          {status === 401 || status === 403 ? (
            <Lock className="h-5 w-5" aria-hidden="true" />
          ) : (
            <AlertCircle className="h-5 w-5" aria-hidden="true" />
          )}
        </div>
        <div className="space-y-1">
          <h1 className="text-[18px] font-black text-[#0F172A]">
            {status === 401
              ? "로그인이 필요한 비공개 리그입니다"
              : status === 403
              ? "비공개 리그 접근 권한이 없습니다"
              : status === 404
              ? "리그를 찾을 수 없습니다"
              : "리그를 불러오지 못했습니다"}
          </h1>
          <p className="text-[13px] font-medium text-[#475569]">
            {errorState?.message ?? "잠시 후 다시 시도해주세요."}
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
          {status === 401 && (
            <button
              type="button"
              onClick={() =>
                openAuthModal("비공개 리그를 보려면 먼저 로그인해주세요.")
              }
              className="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl bg-[#00985F] px-4 text-[13px] font-extrabold text-white transition hover:bg-[#007A4D]"
            >
              <LogIn className="h-4 w-4" aria-hidden="true" />
              <span>로그인하기</span>
            </button>
          )}
          {status !== 401 && status !== 403 && status !== 404 && (
            <button
              type="button"
              onClick={() => void loadDetail()}
              className="inline-flex h-10 items-center justify-center rounded-xl bg-[#00985F] px-4 text-[13px] font-extrabold text-white transition hover:bg-[#007A4D]"
            >
              다시 시도
            </button>
          )}
          <Link
            href="/leagues"
            className="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-4 text-[13px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:text-[#007A4D]"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>리그 목록으로</span>
          </Link>
        </div>
      </div>
    );
  }

  const nowMs = mounted ? Date.now() : 0;
  const status = league.isFinalized
    ? "ENDED"
    : nowMs
    ? deriveLeagueStatus(league, nowMs)
    : league.status;
  const isEnded = league.isFinalized || status === "ENDED";
  const statusMeta = getLeagueStatusMeta(status);
  const compLabels = formatCompetitionLabels(league.competitionScope);
  const invitePath = `/leagues/join/${league.inviteCode}`;
  const inviteUrl = origin ? `${origin}${invitePath}` : invitePath;
  const joinDeadlineMs = Date.parse(league.joinDeadline);
  const canJoinNow =
    !league.isMember &&
    status !== "ENDED" &&
    league.memberCount < league.maxMembers &&
    (!nowMs || !Number.isFinite(joinDeadlineMs) || nowMs < joinDeadlineMs);

  return (
    <div className="space-y-5">
      <div>
        <Link
          href="/leagues"
          className="inline-flex items-center gap-1.5 text-[13px] font-extrabold text-[#475569] transition hover:text-[#007A4D]"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>친구 리그 목록</span>
        </Link>
      </div>

      {actionFeedback && (
        <div
          role={actionFeedback.tone === "error" ? "alert" : "status"}
          className={`flex items-start gap-2 rounded-2xl border px-4 py-3 text-[13px] font-bold ${
            actionFeedback.tone === "error"
              ? "border-[#FDA4AF] bg-[#FFF1F2] text-[#BE123C]"
              : "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
          }`}
        >
          {actionFeedback.tone === "error" ? (
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span>{actionFeedback.text}</span>
        </div>
      )}

      {/* Detail Hero Card */}
      <section className="space-y-4 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 sm:p-6">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`rounded-md border px-2 py-0.5 text-[12px] font-extrabold ${statusMeta.className}`}
              >
                {statusMeta.label}
              </span>
              <span className="inline-flex items-center gap-1 rounded-md border border-[#D5DDE5] bg-[#EFF4F2] px-2 py-0.5 text-[12px] font-bold text-[#475569]">
                {league.visibility === "private" ? (
                  <Lock className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <Globe className="h-3 w-3" aria-hidden="true" />
                )}
                {league.visibility === "private" ? "비공개" : "공개"}
              </span>
              {league.isOwner && (
                <span className="rounded-md border border-[#D5DDE5] bg-[#FFFFFF] px-2 py-0.5 text-[12px] font-extrabold text-[#0F172A]">
                  내가 만든 리그
                </span>
              )}
            </div>
            <h1 className="break-words text-[22px] font-black tracking-[-0.03em] text-[#0F172A] sm:text-[26px]">
              {league.name}
            </h1>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {isEnded ? (
              <span className="inline-flex h-11 items-center gap-2 whitespace-nowrap rounded-xl border border-[#CBD5E1] bg-[#F6F8F7] px-4 text-[13px] font-extrabold text-[#475569]">
                <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  {league.isFinalized
                    ? "종료된 리그 · 최종 순위 확정"
                    : "종료된 리그 · 최종 순위 집계 중"}
                </span>
              </span>
            ) : league.isMember && league.myWalletId ? (
              <button
                type="button"
                disabled={isActivating}
                onClick={() => void handleTradeWithLeagueWallet()}
                className="inline-flex h-11 items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-[#00985F] px-4 text-[13px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D] active:scale-[0.98] disabled:opacity-60"
              >
                {isActivating ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Trophy className="h-4 w-4" aria-hidden="true" />
                )}
                <span>이 리그 지갑으로 거래하기</span>
              </button>
            ) : canJoinNow ? (
              <button
                type="button"
                disabled={isJoining}
                onClick={() => void handleJoin()}
                className="inline-flex h-11 items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-[#00985F] px-5 text-[13px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D] active:scale-[0.98] disabled:opacity-60"
              >
                {isJoining && (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                )}
                <span>리그 참여하기</span>
              </button>
            ) : (
              <span className="inline-flex h-11 items-center rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-4 text-[13px] font-extrabold text-[#475569]">
                {league.memberCount >= league.maxMembers
                  ? "정원이 마감되었습니다"
                  : "참여 마감 시각이 지났습니다"}
              </span>
            )}
          </div>
        </div>

        {/* Metadata Grid */}
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-3">
            <span className="flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
              <Coins className="h-3.5 w-3.5 text-[#00985F]" aria-hidden="true" />
              시작 잔액
            </span>
            <p className="mt-1 font-mono text-[16px] font-black text-[#0F172A] tabular-nums">
              {league.startingBalance.toLocaleString()} P
            </p>
          </div>

          <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-3">
            <span className="flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
              <Users className="h-3.5 w-3.5 text-[#00985F]" aria-hidden="true" />
              참여 인원
            </span>
            <p className="mt-1 font-mono text-[16px] font-black text-[#0F172A] tabular-nums">
              {league.memberCount} / {league.maxMembers}명
            </p>
          </div>

          <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-3">
            <span className="flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
              <Calendar className="h-3.5 w-3.5 text-[#00985F]" aria-hidden="true" />
              리그 기간
            </span>
            <p className="mt-1 text-[12px] font-extrabold leading-snug text-[#0F172A] tabular-nums">
              {formatLeagueDateTime(league.startsAt)}
              <br />~ {formatLeagueDateTime(league.endsAt)}
            </p>
          </div>

          <div className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-3">
            <span className="flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
              <Calendar className="h-3.5 w-3.5 text-[#475569]" aria-hidden="true" />
              참여 마감
            </span>
            <p className="mt-1 text-[13px] font-extrabold text-[#0F172A] tabular-nums">
              {formatLeagueDateTime(league.joinDeadline)}
            </p>
          </div>
        </div>

        {/* My wallet summary when member */}
        {league.isMember && league.myWalletId && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#6EE7B7] bg-[#ECFDF5] px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-[13px] font-extrabold text-[#007A4D]">
              <Wallet className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>내 리그 지갑 보유 현금</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="font-mono text-[15px] font-black text-[#007A4D] tabular-nums">
                {(
                  league.myWalletCashBalance ?? league.startingBalance
                ).toLocaleString()}{" "}
                P
              </span>
              <span className="rounded-md border border-[#6EE7B7] bg-[#FFFFFF] px-2 py-0.5 text-[12px] font-extrabold text-[#007A4D]">
                {league.myFirstFillAt ? "거래 완료" : "거래 없음"}
              </span>
            </div>
          </div>
        )}

        {/* Competition scope */}
        <div className="space-y-1.5">
          <span className="block text-[12px] font-extrabold text-[#475569]">
            허용 대회 범위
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
      </section>

      {league.isFinalized && <LeagueResultCard detail={league} />}

      <LeagueLeaderboard
        league={league}
        status={status}
        isPolling={isPolling}
        isRefreshing={isRefreshing}
        refreshError={refreshError}
        onRefresh={() => void loadDetail({ silent: true })}
      />

      {/* Invite Share Card */}
      {league.inviteCode && (
        <section className="space-y-3 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 sm:p-5">
          <div className="flex items-center gap-2">
            <Link2 className="h-4 w-4 text-[#00985F]" aria-hidden="true" />
            <h2 className="text-[15px] font-black text-[#0F172A]">
              친구 초대하기
            </h2>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3.5 py-2.5">
              <div className="min-w-0">
                <span className="block text-[12px] font-bold text-[#475569]">
                  초대 코드
                </span>
                <p
                  data-testid="league-invite-code"
                  className="font-mono text-[18px] font-black tracking-[0.16em] text-[#0F172A] tabular-nums"
                >
                  {league.inviteCode}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCopy("code", league.inviteCode)}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-3 text-[12px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:text-[#007A4D]"
              >
                {copiedTarget === "code" ? (
                  <>
                    <Check
                      className="h-3.5 w-3.5 text-[#00985F]"
                      aria-hidden="true"
                    />
                    <span className="text-[#007A4D]">복사됨</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>코드 복사</span>
                  </>
                )}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3.5 py-2.5">
              <div className="min-w-0">
                <span className="block text-[12px] font-bold text-[#475569]">
                  초대 링크
                </span>
                <p className="truncate font-mono text-[12px] font-bold text-[#0F172A]">
                  {inviteUrl}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCopy("link", inviteUrl)}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#00985F] bg-[#ECFDF5] px-3 text-[12px] font-extrabold text-[#007A4D] transition hover:bg-[#00985F] hover:text-white"
              >
                {copiedTarget === "link" ? (
                  <>
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>복사됨</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>링크 복사</span>
                  </>
                )}
              </button>
            </div>
          </div>

          <span className="sr-only" role="status" aria-live="polite">
            {liveStatusText}
          </span>
        </section>
      )}

      {/* Member List Section (L2B: membership & firstFillAt trade activity only) */}
      <section className="space-y-3 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 sm:p-5">
        <div className="flex flex-col justify-between gap-1 sm:flex-row sm:items-center">
          <h2 className="text-[15px] font-black text-[#0F172A]">
            참여 멤버 ({league.members.length}명)
          </h2>
          <p className="text-[12px] font-medium text-[#475569]">
            최소 1회 이상 체결된 멤버는 &ldquo;거래 완료&rdquo;로 표시됩니다.
          </p>
        </div>

        <ul className="divide-y divide-[#EFF4F2]">
          {league.members.map((member) => {
            const canKick =
              !isEnded && league.isOwner && !member.isSelf && !member.isOwner;
            const isConfirming = confirmKickUserId === member.userId;
            const isKicking = kickingUserId === member.userId;

            return (
              <li
                key={member.userId}
                className="flex flex-col justify-between gap-2.5 py-3 first:pt-1 last:pb-0 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[14px] font-extrabold text-[#0F172A]">
                      {member.nickname}
                    </span>
                    {member.isOwner && (
                      <span className="rounded-md border border-[#6EE7B7] bg-[#ECFDF5] px-1.5 py-0.5 text-[12px] font-extrabold text-[#007A4D]">
                        방장
                      </span>
                    )}
                    {member.isSelf && (
                      <span className="rounded-md border border-[#D5DDE5] bg-[#EFF4F2] px-1.5 py-0.5 text-[12px] font-extrabold text-[#0F172A]">
                        나
                      </span>
                    )}
                  </div>
                  <p className="text-[12px] font-medium text-[#475569] tabular-nums">
                    참여: {formatLeagueDateTime(member.joinedAt)}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`rounded-md border px-2 py-0.5 text-[12px] font-extrabold ${
                      member.firstFillAt
                        ? "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]"
                        : "border-[#D5DDE5] bg-[#F6F8F7] text-[#475569]"
                    }`}
                  >
                    {member.firstFillAt ? "거래 완료" : "거래 없음"}
                  </span>

                  {canKick &&
                    (isConfirming ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isKicking}
                          onClick={() =>
                            void handleKickMember(
                              member.userId,
                              member.nickname
                            )
                          }
                          className="inline-flex h-8 items-center gap-1 rounded-lg bg-[#E11D48] px-2.5 text-[12px] font-extrabold text-white transition hover:bg-[#BE123C] disabled:opacity-60"
                        >
                          {isKicking && (
                            <Loader2
                              className="h-3.5 w-3.5 animate-spin"
                              aria-hidden="true"
                            />
                          )}
                          <span>강퇴 확인</span>
                        </button>
                        <button
                          type="button"
                          disabled={isKicking}
                          onClick={() => setConfirmKickUserId(null)}
                          className="inline-flex h-8 items-center rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 text-[12px] font-bold text-[#475569] transition hover:text-[#0F172A]"
                        >
                          취소
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmKickUserId(member.userId)}
                        className="inline-flex h-8 items-center gap-1 rounded-lg border border-[#FDA4AF] bg-[#FFF1F2] px-2.5 text-[12px] font-extrabold text-[#BE123C] transition hover:bg-[#E11D48] hover:text-white"
                      >
                        <UserMinus className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>강퇴</span>
                      </button>
                    ))}
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}

export default function LeagueDetailPage() {
  const params = useParams<{ id: string }>();
  const rawId = typeof params?.id === "string" ? params.id : "";
  let decodedId = rawId;
  try {
    decodedId = rawId ? decodeURIComponent(rawId) : "";
  } catch {
    decodedId = rawId;
  }

  return (
    <LeaguePageShell redirectPath={decodedId ? `/leagues/${decodedId}` : "/leagues"}>
      <LeagueDetailContent leagueId={decodedId} />
    </LeaguePageShell>
  );
}
