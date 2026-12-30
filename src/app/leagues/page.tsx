"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  ArrowRight,
  Calendar,
  Coins,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Trophy,
  Users,
} from "lucide-react";
import LeaguePageShell, {
  useLeagueShellAuth,
} from "@/components/leagues/LeaguePageShell";
import CreateLeagueModal from "@/components/leagues/CreateLeagueModal";
import LeagueBadgePill, {
  LeagueBadgeStrip,
} from "@/components/leagues/LeagueBadgePill";
import { useUserLeagueBadges } from "@/components/leagues/useUserLeagueBadges";
import {
  formatCompetitionLabels,
  formatLeagueDateTime,
  formatLeagueReturnPct,
  getLeagueReturnToneClass,
  getLeagueStatusMeta,
} from "@/components/leagues/leagueUiHelpers";
import { useTradeStore } from "@/store/useTradeStore";
import {
  INVITE_CODE_LENGTH,
  deriveLeagueStatus,
  isInviteCodeFormat,
  normalizeInviteCode,
  type LeagueSummary,
} from "@/lib/leagues";

function LeaguesHubContent() {
  const router = useRouter();
  const { openAuthModal } = useLeagueShellAuth();

  const user = useTradeStore((s) => s.user);
  const myLeagues = useTradeStore((s) => s.myLeagues);
  const isLoadingMyLeagues = useTradeStore((s) => s.isLoadingMyLeagues);
  const activeWalletId = useTradeStore((s) => s.activeWalletId);
  const activateWallet = useTradeStore((s) => s.activateWallet);
  const setActiveTab = useTradeStore((s) => s.setActiveTab);
  const hydrateMyLeaguesFromServer = useTradeStore(
    (s) => s.hydrateMyLeaguesFromServer
  );

  const [mounted, setMounted] = useState(false);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [inviteInput, setInviteInput] = useState("");
  const [inviteError, setInviteError] = useState<string | null>(null);

  const [publicLeagues, setPublicLeagues] = useState<LeagueSummary[]>([]);
  const [isLoadingPublic, setIsLoadingPublic] = useState(true);
  const [publicError, setPublicError] = useState<string | null>(null);

  const [joiningLeagueId, setJoiningLeagueId] = useState<string | null>(null);
  const [activatingWalletId, setActivatingWalletId] = useState<string | null>(
    null
  );
  const [actionError, setActionError] = useState<string | null>(null);

  const badges = useUserLeagueBadges(mounted ? user?.id : null);

  const fetchPublicLeagues = useCallback(async () => {
    setIsLoadingPublic(true);
    setPublicError(null);
    try {
      const res = await fetch("/api/leagues", { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        leagues?: LeagueSummary[];
        message?: string;
      } | null;
      if (!res.ok || !data?.success || !Array.isArray(data.leagues)) {
        setPublicError(
          data?.message ?? "공개 리그 목록을 불러오지 못했습니다."
        );
        return;
      }
      setPublicLeagues(data.leagues);
    } catch {
      setPublicError("네트워크 오류로 공개 리그 목록을 불러오지 못했습니다.");
    } finally {
      setIsLoadingPublic(false);
    }
  }, []);

  useEffect(() => {
    setMounted(true);
    void fetchPublicLeagues();
  }, [fetchPublicLeagues]);

  const myLeagueById = useMemo(
    () => new Map(myLeagues.map((league) => [league.id, league])),
    [myLeagues]
  );

  const handleOpenCreate = () => {
    if (!user) {
      openAuthModal("새 친구 리그를 만들려면 로그인이 필요합니다.");
      return;
    }
    setIsCreateModalOpen(true);
  };

  const handleInviteSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const normalized = normalizeInviteCode(inviteInput);
    if (!isInviteCodeFormat(normalized)) {
      setInviteError("초대 코드는 6자리 영문 대문자와 숫자 조합입니다.");
      return;
    }
    setInviteError(null);
    router.push(`/leagues/join/${encodeURIComponent(normalized)}`);
  };

  const handleTradeWithWallet = async (walletId: string) => {
    if (activatingWalletId) return;
    setActionError(null);
    setActivatingWalletId(walletId);
    try {
      await activateWallet(walletId);
      setActiveTab("MATCHES");
      router.push("/");
    } finally {
      setActivatingWalletId(null);
    }
  };

  const handleJoinPublicLeague = async (league: LeagueSummary) => {
    if (!user) {
      openAuthModal(`"${league.name}" 리그에 참여하려면 로그인이 필요합니다.`);
      return;
    }
    if (joiningLeagueId) return;
    setActionError(null);
    setJoiningLeagueId(league.id);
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
        league?: { id?: string };
      } | null;

      if (!res.ok || !data?.success) {
        setActionError(data?.message ?? "리그에 참여하지 못했습니다.");
        return;
      }
      await hydrateMyLeaguesFromServer();
      router.push(`/leagues/${league.id}`);
    } catch {
      setActionError("네트워크 오류로 리그 참여를 처리하지 못했습니다.");
    } finally {
      setJoiningLeagueId(null);
    }
  };

  const nowMs = mounted ? Date.now() : 0;

  return (
    <div className="space-y-6">
      {/* Page header */}
      <section className="flex flex-col justify-between gap-4 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 sm:flex-row sm:items-center sm:p-5">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#ECFDF5] text-[#007A4D] border border-[#6EE7B7]">
              <Trophy className="h-4 w-4" aria-hidden="true" />
            </span>
            <h1 className="text-[20px] font-black tracking-[-0.03em] text-[#0F172A] sm:text-[22px]">
              친구 리그
            </h1>
          </div>
          <p className="text-[13px] font-medium text-[#475569]">
            같은 기간과 100,000P 시드로 시작하는 전용 리그 지갑에서 친구들과 수익률을 겨뤄보세요.
          </p>
        </div>

        <button
          type="button"
          onClick={handleOpenCreate}
          className="inline-flex h-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-[#00985F] px-4 text-[13px] font-extrabold text-white shadow-sm transition hover:bg-[#007A4D] active:scale-[0.98]"
        >
          <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>새 리그 만들기</span>
        </button>
      </section>

      {actionError && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-2xl border border-[#FDA4AF] bg-[#FFF1F2] px-4 py-3 text-[13px] font-bold text-[#BE123C]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{actionError}</span>
        </div>
      )}

      {/* Invite code join card */}
      <section className="rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4 sm:p-5">
        <form
          onSubmit={handleInviteSubmit}
          noValidate
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
        >
          <div className="flex-1 space-y-1.5">
            <label
              htmlFor="league-invite-code"
              className="flex items-center gap-1.5 text-[13px] font-extrabold text-[#0F172A]"
            >
              <KeyRound className="h-4 w-4 text-[#00985F]" aria-hidden="true" />
              <span>초대 코드로 참여</span>
            </label>
            <input
              id="league-invite-code"
              type="text"
              value={inviteInput}
              maxLength={INVITE_CODE_LENGTH}
              autoCorrect="off"
              autoCapitalize="characters"
              spellCheck={false}
              onChange={(e) => {
                setInviteInput(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""));
                if (inviteError) setInviteError(null);
              }}
              placeholder="6자리 코드 입력 (예: ABC234)"
              aria-invalid={Boolean(inviteError)}
              aria-describedby={inviteError ? "league-invite-error" : undefined}
              className="h-11 w-full rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3.5 font-mono text-[14px] font-black tracking-[0.14em] text-[#0F172A] placeholder:font-sans placeholder:text-[13px] placeholder:font-normal placeholder:tracking-normal placeholder:text-[#475569] focus:border-[#00985F] focus:bg-[#FFFFFF] focus:outline-none focus:ring-2 focus:ring-[#00985F]/15"
            />
          </div>
          <button
            type="submit"
            className="inline-flex h-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-[#00985F] bg-[#ECFDF5] px-4 text-[13px] font-extrabold text-[#007A4D] transition hover:bg-[#00985F] hover:text-white active:scale-[0.98]"
          >
            <span>초대 확인</span>
            <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          </button>
        </form>
        {inviteError && (
          <p
            id="league-invite-error"
            role="alert"
            className="mt-2 text-[12px] font-bold text-[#BE123C]"
          >
            {inviteError}
          </p>
        )}
      </section>

      {/* Earned top-3 badges */}
      {mounted && user && badges.length > 0 && (
        <section className="space-y-3" aria-labelledby="league-badges-title">
          <h2
            id="league-badges-title"
            className="text-[16px] font-black tracking-[-0.02em] text-[#0F172A]"
          >
            획득한 리그 배지 ({badges.length})
          </h2>
          <LeagueBadgeStrip badges={badges} />
        </section>
      )}

      {/* My Leagues section */}
      {mounted && user && (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[16px] font-black tracking-[-0.02em] text-[#0F172A]">
              내 리그 ({myLeagues.length})
            </h2>
            <button
              type="button"
              onClick={() => void hydrateMyLeaguesFromServer()}
              className="inline-flex items-center gap-1 rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 py-1 text-[12px] font-bold text-[#475569] transition hover:border-[#00985F] hover:text-[#007A4D]"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${isLoadingMyLeagues ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>새로고침</span>
            </button>
          </div>

          {isLoadingMyLeagues && myLeagues.length === 0 ? (
            <div className="flex items-center justify-center gap-2 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] py-10 text-[13px] font-bold text-[#475569]">
              <Loader2 className="h-4 w-4 animate-spin text-[#00985F]" aria-hidden="true" />
              <span>내 리그 목록을 불러오는 중...</span>
            </div>
          ) : myLeagues.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[#D5DDE5] bg-[#FFFFFF] px-4 py-8 text-center">
              <p className="text-[14px] font-extrabold text-[#0F172A]">
                아직 참여 중인 리그가 없습니다
              </p>
              <p className="mt-1 text-[12px] font-medium text-[#475569]">
                새 리그를 만들어 친구를 초대하거나 아래 공개 리그에 참여해보세요.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {myLeagues.map((league) => {
                const status = nowMs
                  ? deriveLeagueStatus(league, nowMs)
                  : league.status;
                const statusMeta = getLeagueStatusMeta(status);
                const isEnded = status === "ENDED";
                const compLabels = formatCompetitionLabels(
                  league.competitionScope
                );
                const isActiveWallet =
                  Boolean(league.walletId) &&
                  league.walletId === activeWalletId;
                const cashBalance =
                  league.walletCashBalance ?? league.startingBalance;

                return (
                  <article
                    key={league.id}
                    className={`flex flex-col justify-between gap-3 rounded-2xl border bg-[#FFFFFF] p-4 transition ${
                      isActiveWallet
                        ? "border-[#00985F] ring-1 ring-[#00985F]/20"
                        : "border-[#D5DDE5]"
                    }`}
                  >
                    <div className="space-y-2.5">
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
                            방장
                          </span>
                        )}
                        {isActiveWallet && (
                          <span className="rounded-md border border-[#6EE7B7] bg-[#ECFDF5] px-2 py-0.5 text-[12px] font-extrabold text-[#007A4D]">
                            활성 지갑
                          </span>
                        )}
                      </div>

                      <div>
                        <Link
                          href={`/leagues/${league.id}`}
                          className="block truncate text-[16px] font-black tracking-[-0.02em] text-[#0F172A] hover:text-[#007A4D] hover:underline"
                        >
                          {league.name}
                        </Link>
                        <p className="mt-1 flex items-center gap-1.5 text-[12px] font-semibold text-[#475569] tabular-nums">
                          <Calendar className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span className="truncate">
                            {formatLeagueDateTime(league.startsAt)} ~{" "}
                            {formatLeagueDateTime(league.endsAt)}
                          </span>
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {compLabels.slice(0, 3).map((label) => (
                          <span
                            key={label}
                            className="rounded-md border border-[#D5DDE5] bg-[#F6F8F7] px-2 py-0.5 text-[12px] font-bold text-[#475569]"
                          >
                            {label}
                          </span>
                        ))}
                        {compLabels.length > 3 && (
                          <span className="rounded-md border border-[#D5DDE5] bg-[#F6F8F7] px-2 py-0.5 text-[12px] font-bold text-[#475569]">
                            +{compLabels.length - 3}
                          </span>
                        )}
                      </div>

                      {isEnded ? (
                        <div className="flex items-center justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3 py-2">
                          <div className="flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
                            <Trophy className="h-3.5 w-3.5 text-[#00985F]" aria-hidden="true" />
                            <span>최종 결과</span>
                          </div>
                          {league.finalizedAt === null ? (
                            <span className="text-[12px] font-bold text-[#475569]">
                              결과 집계 중
                            </span>
                          ) : league.finalRank == null ? (
                            <span className="text-[12px] font-bold text-[#475569]">
                              거래 없음
                            </span>
                          ) : (
                            <span className="flex items-center gap-1.5">
                              {league.finalRank <= 3 ? (
                                <LeagueBadgePill
                                  rank={league.badgeRank ?? league.finalRank}
                                />
                              ) : (
                                <span className="font-mono text-[14px] font-black text-[#0F172A] tabular-nums">
                                  {league.finalRank}위
                                </span>
                              )}
                              {league.finalReturnPct != null && (
                                <span
                                  className={`whitespace-nowrap font-mono text-[13px] font-black tabular-nums ${getLeagueReturnToneClass(league.finalReturnPct)}`}
                                >
                                  {formatLeagueReturnPct(league.finalReturnPct)}
                                </span>
                              )}
                            </span>
                          )}
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-2 rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3 py-2">
                          <div className="flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
                            <Coins className="h-3.5 w-3.5 text-[#00985F]" aria-hidden="true" />
                            <span>지갑 잔액</span>
                          </div>
                          <span className="font-mono text-[14px] font-black text-[#0F172A] tabular-nums">
                            {cashBalance.toLocaleString()} P
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-[#EFF4F2] pt-3">
                      <span className="flex items-center gap-1 text-[12px] font-bold text-[#475569] tabular-nums">
                        <Users className="h-3.5 w-3.5" aria-hidden="true" />
                        {league.memberCount}/{league.maxMembers}명 ·{" "}
                        {league.firstFillAt ? "거래 완료" : "거래 없음"}
                      </span>

                      <div className="flex items-center gap-1.5">
                        {isEnded ? (
                          <Link
                            href={`/leagues/${league.id}`}
                            className="inline-flex h-9 items-center justify-center gap-1 whitespace-nowrap rounded-lg bg-[#00985F] px-3 text-[12px] font-extrabold text-white transition hover:bg-[#007A4D]"
                          >
                            <Trophy className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>결과 보기</span>
                          </Link>
                        ) : (
                          <Link
                            href={`/leagues/${league.id}`}
                            className="inline-flex h-9 items-center justify-center rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-3 text-[12px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:text-[#007A4D]"
                          >
                            상세
                          </Link>
                        )}
                        {!isEnded && league.walletId && (
                          <button
                            type="button"
                            disabled={activatingWalletId === league.walletId}
                            onClick={() =>
                              void handleTradeWithWallet(league.walletId!)
                            }
                            className="inline-flex h-9 items-center justify-center gap-1 rounded-lg bg-[#00985F] px-3 text-[12px] font-extrabold text-white transition hover:bg-[#007A4D] disabled:opacity-60"
                          >
                            {activatingWalletId === league.walletId && (
                              <Loader2
                                className="h-3.5 w-3.5 animate-spin"
                                aria-hidden="true"
                              />
                            )}
                            <span>거래하기</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Public Leagues section */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[16px] font-black tracking-[-0.02em] text-[#0F172A]">
            공개 리그 ({publicLeagues.length})
          </h2>
          <button
            type="button"
            onClick={() => void fetchPublicLeagues()}
            className="inline-flex items-center gap-1 rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 py-1 text-[12px] font-bold text-[#475569] transition hover:border-[#00985F] hover:text-[#007A4D]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isLoadingPublic ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            <span>새로고침</span>
          </button>
        </div>

        {publicError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-2xl border border-[#FDA4AF] bg-[#FFF1F2] px-4 py-3 text-[13px] font-bold text-[#BE123C]"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{publicError}</span>
          </div>
        )}

        {isLoadingPublic && publicLeagues.length === 0 ? (
          <div className="flex items-center justify-center gap-2 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] py-12 text-[13px] font-bold text-[#475569]">
            <Loader2 className="h-4 w-4 animate-spin text-[#00985F]" aria-hidden="true" />
            <span>공개 리그 목록을 불러오는 중...</span>
          </div>
        ) : publicLeagues.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[#D5DDE5] bg-[#FFFFFF] px-4 py-10 text-center">
            <p className="text-[14px] font-extrabold text-[#0F172A]">
              열려 있는 공개 리그가 아직 없습니다
            </p>
            <p className="mt-1 text-[12px] font-medium text-[#475569]">
              공개 리그는 새 방식으로 준비하고 있습니다. 비공개 리그를 만들어 친구를 초대해보세요.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {publicLeagues.map((league) => {
              const status = nowMs
                ? deriveLeagueStatus(league, nowMs)
                : league.status;
              const statusMeta = getLeagueStatusMeta(status);
              const compLabels = formatCompetitionLabels(
                league.competitionScope
              );
              const myEntry = myLeagueById.get(league.id);
              const joinDeadlineMs = Date.parse(league.joinDeadline);
              const canJoinNow =
                !myEntry &&
                status !== "ENDED" &&
                league.memberCount < league.maxMembers &&
                (!nowMs ||
                  !Number.isFinite(joinDeadlineMs) ||
                  nowMs < joinDeadlineMs);

              return (
                <article
                  key={league.id}
                  className="flex flex-col justify-between gap-3 rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] p-4"
                >
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded-md border px-2 py-0.5 text-[12px] font-extrabold ${statusMeta.className}`}
                        >
                          {statusMeta.label}
                        </span>
                        {myEntry && (
                          <span className="rounded-md border border-[#6EE7B7] bg-[#ECFDF5] px-2 py-0.5 text-[12px] font-extrabold text-[#007A4D]">
                            참여 중
                          </span>
                        )}
                      </div>
                      <span className="font-mono text-[12px] font-extrabold text-[#475569] tabular-nums">
                        {league.memberCount}/{league.maxMembers}명
                      </span>
                    </div>

                    <div>
                      <Link
                        href={`/leagues/${league.id}`}
                        className="block truncate text-[16px] font-black tracking-[-0.02em] text-[#0F172A] hover:text-[#007A4D] hover:underline"
                      >
                        {league.name}
                      </Link>
                      {league.ownerNickname && (
                        <p className="mt-0.5 text-[12px] font-semibold text-[#475569]">
                          방장 {league.ownerNickname}
                        </p>
                      )}
                    </div>

                    <div className="space-y-1 text-[12px] font-semibold text-[#475569] tabular-nums">
                      <p className="flex items-center gap-1.5">
                        <Calendar className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span className="truncate">
                          {formatLeagueDateTime(league.startsAt)} ~{" "}
                          {formatLeagueDateTime(league.endsAt)}
                        </span>
                      </p>
                      <p>
                        참여 마감: {formatLeagueDateTime(league.joinDeadline)} ·
                        시드 {league.startingBalance.toLocaleString()}P
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {compLabels.slice(0, 3).map((label) => (
                        <span
                          key={label}
                          className="rounded-md border border-[#D5DDE5] bg-[#F6F8F7] px-2 py-0.5 text-[12px] font-bold text-[#475569]"
                        >
                          {label}
                        </span>
                      ))}
                      {compLabels.length > 3 && (
                        <span className="rounded-md border border-[#D5DDE5] bg-[#F6F8F7] px-2 py-0.5 text-[12px] font-bold text-[#475569]">
                          +{compLabels.length - 3}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2 border-t border-[#EFF4F2] pt-3">
                    <Link
                      href={`/leagues/${league.id}`}
                      className="inline-flex h-9 items-center justify-center rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-3 text-[12px] font-extrabold text-[#0F172A] transition hover:border-[#00985F] hover:text-[#007A4D]"
                    >
                      상세 보기
                    </Link>

                    {myEntry?.walletId && status !== "ENDED" ? (
                      <button
                        type="button"
                        disabled={activatingWalletId === myEntry.walletId}
                        onClick={() =>
                          void handleTradeWithWallet(myEntry.walletId!)
                        }
                        className="inline-flex h-9 items-center justify-center gap-1 rounded-lg bg-[#00985F] px-3 text-[12px] font-extrabold text-white transition hover:bg-[#007A4D] disabled:opacity-60"
                      >
                        거래하기
                      </button>
                    ) : canJoinNow ? (
                      <button
                        type="button"
                        disabled={joiningLeagueId === league.id}
                        onClick={() => void handleJoinPublicLeague(league)}
                        className="inline-flex h-9 items-center justify-center gap-1 rounded-lg bg-[#00985F] px-3.5 text-[12px] font-extrabold text-white transition hover:bg-[#007A4D] disabled:opacity-60"
                      >
                        {joiningLeagueId === league.id && (
                          <Loader2
                            className="h-3.5 w-3.5 animate-spin"
                            aria-hidden="true"
                          />
                        )}
                        <span>참여하기</span>
                      </button>
                    ) : (
                      <span className="inline-flex h-9 items-center rounded-lg border border-[#D5DDE5] bg-[#F6F8F7] px-3 text-[12px] font-bold text-[#475569]">
                        {status === "ENDED"
                          ? "종료됨"
                          : league.memberCount >= league.maxMembers
                          ? "정원 마감"
                          : "참여 마감"}
                      </span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <CreateLeagueModal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
      />
    </div>
  );
}

export default function LeaguesPage() {
  return (
    <LeaguePageShell redirectPath="/leagues">
      <LeaguesHubContent />
    </LeaguePageShell>
  );
}
