"use client";

import React, { useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, Check, Coins, Loader2, Trophy, X } from "lucide-react";
import ModalPortal from "@/components/ModalPortal";
import { useTradeStore } from "@/store/useTradeStore";
import { SUPPORTED_COMPETITIONS } from "@/lib/competitions";
import {
  DEFAULT_LEAGUE_MAX_MEMBERS,
  LEAGUE_STARTING_BALANCE,
  MAX_LEAGUE_MAX_MEMBERS,
  MAX_LEAGUE_NAME_LENGTH,
  MIN_LEAGUE_MAX_MEMBERS,
  computeMaxJoinDeadlineMs,
  validateLeagueSchedule,
  type LeagueVisibility,
} from "@/lib/leagues";
import {
  formatLeagueDateTime,
  toDateTimeLocalValue,
} from "@/components/leagues/leagueUiHelpers";

type SchedulePreset = "matchday24h" | "week7d" | "custom";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

interface CreateLeagueModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface FieldErrors {
  name?: string;
  maxMembers?: string;
  startsAt?: string;
  endsAt?: string;
  joinDeadline?: string;
}

/**
 * Fullscreen modal for creating a new league wallet. Mounted through
 * `ModalPortal` so it locks scroll, closes on Escape, and escapes local
 * stacking contexts.
 */
export default function CreateLeagueModal({
  isOpen,
  onClose,
}: CreateLeagueModalProps) {
  const router = useRouter();
  const titleId = useId();
  const nameId = useId();
  const maxMembersId = useId();
  const startsAtId = useId();
  const endsAtId = useId();
  const joinDeadlineId = useId();

  const user = useTradeStore((s) => s.user);
  const hydrateMyLeaguesFromServer = useTradeStore(
    (s) => s.hydrateMyLeaguesFromServer
  );

  const [name, setName] = useState("");
  const [visibility, setVisibility] = useState<LeagueVisibility>("public");
  const [preset, setPreset] = useState<SchedulePreset>("matchday24h");
  const [customStartsAt, setCustomStartsAt] = useState(() =>
    toDateTimeLocalValue(Date.now())
  );
  const [customEndsAt, setCustomEndsAt] = useState(() =>
    toDateTimeLocalValue(Date.now() + DAY_MS)
  );
  const [customJoinDeadline, setCustomJoinDeadline] = useState("");
  const [selectedCompetitions, setSelectedCompetitions] = useState<string[]>([]);
  const [maxMembersInput, setMaxMembersInput] = useState(
    String(DEFAULT_LEAGUE_MAX_MEMBERS)
  );
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const backdropPointerDownRef = useRef(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const maxMembersInputRef = useRef<HTMLInputElement>(null);
  const startsAtInputRef = useRef<HTMLInputElement>(null);
  const endsAtInputRef = useRef<HTMLInputElement>(null);
  const joinDeadlineInputRef = useRef<HTMLInputElement>(null);

  const customMaxDeadlinePreview = useMemo(() => {
    if (preset !== "custom") return null;
    const startMs = Date.parse(customStartsAt);
    const endMs = Date.parse(customEndsAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
      return null;
    }
    const maxMs = computeMaxJoinDeadlineMs(startMs, endMs);
    return formatLeagueDateTime(new Date(maxMs).toISOString());
  }, [preset, customStartsAt, customEndsAt]);

  if (!isOpen) return null;

  const toggleCompetition = (competitionId: string) => {
    setSelectedCompetitions((prev) =>
      prev.includes(competitionId)
        ? prev.filter((id) => id !== competitionId)
        : [...prev, competitionId]
    );
  };

  const handleSelectPreset = (nextPreset: SchedulePreset) => {
    setPreset(nextPreset);
    setFieldErrors((prev) => ({
      ...prev,
      startsAt: undefined,
      endsAt: undefined,
      joinDeadline: undefined,
    }));
    if (nextPreset === "custom") {
      const now = Date.now();
      setCustomStartsAt(toDateTimeLocalValue(now));
      setCustomEndsAt(toDateTimeLocalValue(now + DAY_MS));
      setCustomJoinDeadline("");
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    if (!user) {
      setSubmitError("로그인이 필요합니다.");
      return;
    }

    const errors: FieldErrors = {};
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length > MAX_LEAGUE_NAME_LENGTH) {
      errors.name = `리그 이름은 1자 이상 ${MAX_LEAGUE_NAME_LENGTH}자 이하로 입력해주세요.`;
    }

    const parsedMaxMembers = Number(maxMembersInput.trim());
    if (
      !Number.isInteger(parsedMaxMembers) ||
      parsedMaxMembers < MIN_LEAGUE_MAX_MEMBERS ||
      parsedMaxMembers > MAX_LEAGUE_MAX_MEMBERS
    ) {
      errors.maxMembers = `최대 인원은 ${MIN_LEAGUE_MAX_MEMBERS}명 이상 ${MAX_LEAGUE_MAX_MEMBERS}명 이하로 입력해주세요.`;
    }

    const nowMs = Date.now();
    let startsAtMs: number;
    let endsAtMs: number;
    let joinDeadlineMs: number | undefined;

    if (preset === "matchday24h") {
      // Backdate start by 10s so the league is immediately ACTIVE on server creation
      // while friends can still join for the first half (12h).
      startsAtMs = nowMs - 10_000;
      endsAtMs = startsAtMs + DAY_MS;
      joinDeadlineMs = startsAtMs + 12 * HOUR_MS;
    } else if (preset === "week7d") {
      startsAtMs = nowMs - 10_000;
      endsAtMs = startsAtMs + 7 * DAY_MS;
      joinDeadlineMs = startsAtMs + Math.floor((7 * DAY_MS) / 2);
    } else {
      startsAtMs = Date.parse(customStartsAt);
      endsAtMs = Date.parse(customEndsAt);
      joinDeadlineMs = customJoinDeadline.trim()
        ? Date.parse(customJoinDeadline)
        : undefined;
      const scheduleResult = validateLeagueSchedule({
        startsAtMs,
        endsAtMs,
        joinDeadlineMs,
        nowMs,
      });
      if (!scheduleResult.ok) {
        errors[scheduleResult.field] = scheduleResult.message;
      }
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setSubmitError(null);
      if (errors.name) nameInputRef.current?.focus();
      else if (errors.startsAt) startsAtInputRef.current?.focus();
      else if (errors.endsAt) endsAtInputRef.current?.focus();
      else if (errors.joinDeadline) joinDeadlineInputRef.current?.focus();
      else if (errors.maxMembers) maxMembersInputRef.current?.focus();
      return;
    }

    setFieldErrors({});
    setSubmitError(null);
    setIsSubmitting(true);

    try {
      const payload: Record<string, unknown> = {
        userId: user.id,
        nickname: user.name,
        name: trimmedName,
        visibility,
        competitionScope: selectedCompetitions,
        maxMembers: parsedMaxMembers,
        startsAt: new Date(startsAtMs).toISOString(),
        endsAt: new Date(endsAtMs).toISOString(),
      };
      if (joinDeadlineMs !== undefined) {
        payload.joinDeadline = new Date(joinDeadlineMs).toISOString();
      }

      const res = await fetch("/api/leagues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        message?: string;
        league?: { id?: string };
        fieldErrors?: Record<string, string>;
      } | null;

      if (!res.ok || !data?.success || !data.league?.id) {
        if (data?.fieldErrors) {
          setFieldErrors({
            name: data.fieldErrors.name,
            maxMembers: data.fieldErrors.maxMembers,
            startsAt: data.fieldErrors.startsAt,
            endsAt: data.fieldErrors.endsAt,
            joinDeadline: data.fieldErrors.joinDeadline,
          });
        }
        setSubmitError(
          data?.message ?? "리그를 생성하지 못했습니다. 잠시 후 다시 시도해주세요."
        );
        return;
      }

      await hydrateMyLeaguesFromServer();
      onClose();
      router.push(`/leagues/${data.league.id}`);
    } catch {
      setSubmitError("네트워크 오류로 리그를 생성하지 못했습니다.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <ModalPortal onClose={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onPointerDown={(e) => {
          backdropPointerDownRef.current = e.target === e.currentTarget;
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget && backdropPointerDownRef.current) {
            onClose();
          }
          backdropPointerDownRef.current = false;
        }}
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3 sm:p-4 animate-fadeIn"
      >
        <div
          className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-[#D5DDE5] bg-[#FFFFFF] shadow-xl"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-2 border-b border-[#D5DDE5] bg-[#EFF4F2] px-4 py-3.5 sm:px-5">
            <div className="flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[#00985F] text-white">
                <Trophy className="h-4 w-4" aria-hidden="true" />
              </span>
              <div>
                <h2
                  id={titleId}
                  className="text-[16px] font-black tracking-[-0.02em] text-[#0F172A]"
                >
                  새 친구 리그 만들기
                </h2>
                <p className="text-[12px] font-semibold text-[#475569]">
                  방장으로 자동 참여되며 전용 리그 지갑이 생성됩니다
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="모달 닫기"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] text-[#475569] transition hover:border-[#00985F] hover:text-[#0F172A]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {/* Form body */}
          <form
            onSubmit={handleSubmit}
            noValidate
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
              {/* League name */}
              <div className="space-y-1.5">
                <label
                  htmlFor={nameId}
                  className="block text-[13px] font-extrabold text-[#0F172A]"
                >
                  리그 이름 <span className="text-[#E11D48]">*</span>
                </label>
                <input
                  ref={nameInputRef}
                  id={nameId}
                  type="text"
                  maxLength={MAX_LEAGUE_NAME_LENGTH}
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (fieldErrors.name) {
                      setFieldErrors((prev) => ({ ...prev, name: undefined }));
                    }
                  }}
                  placeholder="예: 주말 EPL 친구 리그"
                  aria-invalid={Boolean(fieldErrors.name)}
                  aria-describedby={fieldErrors.name ? `${nameId}-err` : undefined}
                  className={`h-11 w-full rounded-xl border bg-[#F6F8F7] px-3.5 text-[14px] font-semibold text-[#0F172A] placeholder:font-normal placeholder:text-[#475569] focus:bg-[#FFFFFF] focus:outline-none focus:ring-2 ${
                    fieldErrors.name
                      ? "border-[#E11D48] focus:border-[#E11D48] focus:ring-[#E11D48]/15"
                      : "border-[#D5DDE5] focus:border-[#00985F] focus:ring-[#00985F]/15"
                  }`}
                />
                {fieldErrors.name && (
                  <p
                    id={`${nameId}-err`}
                    className="text-[12px] font-bold text-[#BE123C]"
                  >
                    {fieldErrors.name}
                  </p>
                )}
              </div>

              {/* Visibility */}
              <fieldset className="space-y-1.5">
                <legend className="text-[13px] font-extrabold text-[#0F172A]">
                  공개 여부
                </legend>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      {
                        value: "public",
                        label: "공개 리그",
                        desc: "공개 목록에 노출됩니다",
                      },
                      {
                        value: "private",
                        label: "비공개 리그",
                        desc: "초대 링크·코드로만 참여",
                      },
                    ] as const
                  ).map((option) => {
                    const active = visibility === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setVisibility(option.value)}
                        className={`rounded-xl border px-3 py-2.5 text-left transition ${
                          active
                            ? "border-[#00985F] bg-[#ECFDF5]"
                            : "border-[#D5DDE5] bg-[#FFFFFF] hover:bg-[#F6F8F7]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span
                            className={`text-[13px] font-extrabold ${
                              active ? "text-[#007A4D]" : "text-[#0F172A]"
                            }`}
                          >
                            {option.label}
                          </span>
                          {active && (
                            <Check
                              className="h-4 w-4 shrink-0 text-[#007A4D]"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                        <p className="mt-0.5 text-[12px] font-medium text-[#475569]">
                          {option.desc}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </fieldset>

              {/* Period preset */}
              <fieldset className="space-y-2">
                <legend className="text-[13px] font-extrabold text-[#0F172A]">
                  리그 기간
                </legend>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: "matchday24h", label: "이번 매치데이 (24시간)" },
                      { id: "week7d", label: "1주일" },
                      { id: "custom", label: "직접 설정" },
                    ] as const
                  ).map((item) => {
                    const active = preset === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => handleSelectPreset(item.id)}
                        className={`min-h-[42px] rounded-xl border px-2.5 py-2 text-center text-[12px] font-extrabold leading-tight transition ${
                          active
                            ? "border-[#00985F] bg-[#ECFDF5] text-[#007A4D]"
                            : "border-[#D5DDE5] bg-[#FFFFFF] text-[#475569] hover:bg-[#F6F8F7] hover:text-[#0F172A]"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>

                {preset === "matchday24h" && (
                  <p className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3 py-2 text-[12px] font-semibold text-[#475569]">
                    지금 바로 시작해 24시간 동안 진행되며, 시작 후 12시간까지 친구가 참여할 수 있습니다.
                  </p>
                )}

                {preset === "week7d" && (
                  <p className="rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3 py-2 text-[12px] font-semibold text-[#475569]">
                    지금 바로 시작해 7일간 진행되며, 시작 후 3일 12시간(기간의 절반)까지 참여할 수 있습니다.
                  </p>
                )}

                {preset === "custom" && (
                  <div className="space-y-2.5 rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] p-3">
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label
                          htmlFor={startsAtId}
                          className="block text-[12px] font-extrabold text-[#0F172A]"
                        >
                          시작 시각
                        </label>
                        <input
                          ref={startsAtInputRef}
                          id={startsAtId}
                          type="datetime-local"
                          value={customStartsAt}
                          onChange={(e) => setCustomStartsAt(e.target.value)}
                          aria-invalid={Boolean(fieldErrors.startsAt)}
                          className="h-10 w-full rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 text-[12px] font-bold text-[#0F172A] tabular-nums focus:border-[#00985F] focus:outline-none"
                        />
                        {fieldErrors.startsAt && (
                          <p className="text-[12px] font-bold text-[#BE123C]">
                            {fieldErrors.startsAt}
                          </p>
                        )}
                      </div>

                      <div className="space-y-1">
                        <label
                          htmlFor={endsAtId}
                          className="block text-[12px] font-extrabold text-[#0F172A]"
                        >
                          종료 시각
                        </label>
                        <input
                          ref={endsAtInputRef}
                          id={endsAtId}
                          type="datetime-local"
                          value={customEndsAt}
                          onChange={(e) => setCustomEndsAt(e.target.value)}
                          aria-invalid={Boolean(fieldErrors.endsAt)}
                          className="h-10 w-full rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 text-[12px] font-bold text-[#0F172A] tabular-nums focus:border-[#00985F] focus:outline-none"
                        />
                        {fieldErrors.endsAt && (
                          <p className="text-[12px] font-bold text-[#BE123C]">
                            {fieldErrors.endsAt}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor={joinDeadlineId}
                        className="block text-[12px] font-extrabold text-[#0F172A]"
                      >
                        참여 마감 시각 (선택)
                      </label>
                      <input
                        ref={joinDeadlineInputRef}
                        id={joinDeadlineId}
                        type="datetime-local"
                        value={customJoinDeadline}
                        onChange={(e) => setCustomJoinDeadline(e.target.value)}
                        aria-invalid={Boolean(fieldErrors.joinDeadline)}
                        className="h-10 w-full rounded-lg border border-[#D5DDE5] bg-[#FFFFFF] px-2.5 text-[12px] font-bold text-[#0F172A] tabular-nums focus:border-[#00985F] focus:outline-none"
                      />
                      <p className="text-[12px] font-medium text-[#475569]">
                        비워두면 시작 시각으로 설정됩니다.
                        {customMaxDeadlinePreview
                          ? ` 최대 허용 마감(절반): ${customMaxDeadlinePreview}`
                          : " 리그 기간의 절반까지만 허용됩니다."}
                      </p>
                      {fieldErrors.joinDeadline && (
                        <p className="text-[12px] font-bold text-[#BE123C]">
                          {fieldErrors.joinDeadline}
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </fieldset>

              {/* Competition scope */}
              <fieldset className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <legend className="text-[13px] font-extrabold text-[#0F172A]">
                    대상 대회
                  </legend>
                  {selectedCompetitions.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => setSelectedCompetitions([])}
                      className="text-[12px] font-extrabold text-[#007A4D] hover:underline"
                    >
                      전체 대회로 초기화 ({selectedCompetitions.length}개 선택)
                    </button>
                  ) : (
                    <span className="text-[12px] font-semibold text-[#475569]">
                      미선택 시 전체 대회 허용
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {SUPPORTED_COMPETITIONS.map((comp) => {
                    const selected = selectedCompetitions.includes(comp.id);
                    return (
                      <button
                        key={comp.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => toggleCompetition(comp.id)}
                        className={`rounded-lg border px-2.5 py-1.5 text-[12px] font-bold transition ${
                          selected
                            ? "border-[#00985F] bg-[#ECFDF5] text-[#007A4D]"
                            : "border-[#D5DDE5] bg-[#FFFFFF] text-[#475569] hover:border-[#00985F] hover:text-[#0F172A]"
                        }`}
                      >
                        {comp.name}
                      </button>
                    );
                  })}
                </div>
              </fieldset>

              {/* Max members + Fixed starting balance */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor={maxMembersId}
                    className="block text-[13px] font-extrabold text-[#0F172A]"
                  >
                    최대 인원 ({MIN_LEAGUE_MAX_MEMBERS}~{MAX_LEAGUE_MAX_MEMBERS}명)
                  </label>
                  <input
                    ref={maxMembersInputRef}
                    id={maxMembersId}
                    type="number"
                    inputMode="numeric"
                    min={MIN_LEAGUE_MAX_MEMBERS}
                    max={MAX_LEAGUE_MAX_MEMBERS}
                    value={maxMembersInput}
                    onChange={(e) => {
                      setMaxMembersInput(e.target.value);
                      if (fieldErrors.maxMembers) {
                        setFieldErrors((prev) => ({
                          ...prev,
                          maxMembers: undefined,
                        }));
                      }
                    }}
                    aria-invalid={Boolean(fieldErrors.maxMembers)}
                    className="h-11 w-full rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3.5 font-mono text-[14px] font-extrabold text-[#0F172A] tabular-nums focus:border-[#00985F] focus:bg-[#FFFFFF] focus:outline-none"
                  />
                  {fieldErrors.maxMembers && (
                    <p className="text-[12px] font-bold text-[#BE123C]">
                      {fieldErrors.maxMembers}
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <span className="block text-[13px] font-extrabold text-[#0F172A]">
                    시작 잔액 (고정)
                  </span>
                  <div className="flex h-11 items-center justify-between rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] px-3.5">
                    <span className="flex items-center gap-1.5 text-[12px] font-bold text-[#475569]">
                      <Coins className="h-4 w-4 text-[#00985F]" aria-hidden="true" />
                      공통 시드
                    </span>
                    <span className="font-mono text-[14px] font-black text-[#0F172A] tabular-nums">
                      {LEAGUE_STARTING_BALANCE.toLocaleString()} P
                    </span>
                  </div>
                </div>
              </div>

              {submitError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-[#FDA4AF] bg-[#FFF1F2] px-3.5 py-2.5 text-[13px] font-bold text-[#BE123C]"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{submitError}</span>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="flex items-center justify-end gap-2 border-t border-[#D5DDE5] bg-[#F6F8F7] px-4 py-3 sm:px-5">
              <button
                type="button"
                onClick={onClose}
                className="h-11 rounded-xl border border-[#D5DDE5] bg-[#FFFFFF] px-4 text-[13px] font-extrabold text-[#475569] transition hover:border-[#0F172A] hover:text-[#0F172A]"
              >
                취소
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-[#00985F] px-5 text-[13px] font-extrabold text-white transition hover:bg-[#007A4D] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isSubmitting && (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                )}
                <span>리그 만들기</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </ModalPortal>
  );
}
