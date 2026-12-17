import { normalizeCompetitionId } from "./competitions.ts";

/**
 * Shared domain rules, constants, invite-code helpers, and DTOs for league
 * wallets (`docs/superpowers/specs/2026-12-17-league-wallets-design.md`).
 */

export const LEAGUE_STARTING_BALANCE = 100_000;
export const DEFAULT_LEAGUE_MAX_MEMBERS = 50;
export const MIN_LEAGUE_MAX_MEMBERS = 2;
export const MAX_LEAGUE_MAX_MEMBERS = 200;
export const MAX_OWNED_ACTIVE_LEAGUES = 3;
export const MAX_JOINED_ACTIVE_LEAGUES = 10;
export const MAX_LEAGUE_NAME_LENGTH = 50;
export const INVITE_CODE_LENGTH = 6;

/** Excludes visually ambiguous characters (`0`, `O`, `1`, `I`). Length 32 divides 256 evenly. */
export const INVITE_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const INVITE_CODE_PATTERN = new RegExp(
  `^[${INVITE_CODE_ALPHABET}]{${INVITE_CODE_LENGTH}}$`
);
/** Syntactic 6-character alphanumeric code accepted on lookup routes before alphabet short-circuit. */
const INVITE_CODE_FORMAT_PATTERN = new RegExp(
  `^[A-Z0-9]{${INVITE_CODE_LENGTH}}$`
);

export type LeagueStatus = "RECRUITING" | "ACTIVE" | "ENDED";
export type LeagueVisibility = "public" | "private";

export interface LeagueLifecycleTimestamps {
  startsAt: Date | string | number;
  endsAt: Date | string | number;
  finalizedAt?: Date | string | number | null;
}

export interface LeagueSummary {
  id: string;
  name: string;
  ownerId: string;
  ownerNickname?: string;
  visibility: LeagueVisibility;
  competitionScope: string[];
  startingBalance: number;
  maxMembers: number;
  memberCount: number;
  startsAt: string;
  joinDeadline: string;
  endsAt: string;
  finalizedAt: string | null;
  status: LeagueStatus;
  createdAt: string;
  /** Present on public listings and member-owned views. */
  inviteCode?: string;
  /** Present when returned for a participating user (`mine=1`). */
  walletId?: string;
  walletCashBalance?: number;
  firstFillAt?: string | null;
  isOwner?: boolean;
}

export interface LeagueMemberItem {
  userId: string;
  nickname: string;
  joinedAt: string;
  firstFillAt: string | null;
  isOwner: boolean;
  isSelf: boolean;
  finalRank: number | null;
  finalTotalValue: number | null;
  finalReturnPct: number | null;
}

export interface LeagueDetail extends LeagueSummary {
  inviteCode: string;
  isOwner: boolean;
  isMember: boolean;
  myWalletId: string | null;
  myWalletCashBalance: number | null;
  myFirstFillAt: string | null;
  members: LeagueMemberItem[];
}

export interface LeagueInvitePreview {
  id: string;
  name: string;
  inviteCode: string;
  visibility: LeagueVisibility;
  competitionScope: string[];
  startingBalance: number;
  maxMembers: number;
  memberCount: number;
  startsAt: string;
  joinDeadline: string;
  endsAt: string;
  finalizedAt: string | null;
  status: LeagueStatus;
  /** Populated only when the request includes a logged-in viewer. */
  isMember?: boolean;
  isKicked?: boolean;
  canJoin?: boolean;
  walletId?: string | null;
}

export function toEpochMs(value: Date | string | number): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  return Date.parse(value);
}

/**
 * Derive lifecycle status strictly from timestamps (never stored in the DB):
 * - `finalizedAt != null` -> `"ENDED"`
 * - `now < startsAt` -> `"RECRUITING"`
 * - `startsAt <= now < endsAt` -> `"ACTIVE"`
 * - otherwise (`now >= endsAt`) -> `"ENDED"`
 */
export function deriveLeagueStatus(
  league: LeagueLifecycleTimestamps,
  nowMs: number = Date.now()
): LeagueStatus {
  if (league.finalizedAt !== null && league.finalizedAt !== undefined) {
    return "ENDED";
  }
  const startsAtMs = toEpochMs(league.startsAt);
  const endsAtMs = toEpochMs(league.endsAt);
  if (nowMs < startsAtMs) return "RECRUITING";
  if (nowMs < endsAtMs) return "ACTIVE";
  return "ENDED";
}

/** Generate a cryptographically uniform 6-character invite code (Web Crypto, works on server and browser). */
export function generateInviteCode(): string {
  const bytes = new Uint8Array(INVITE_CODE_LENGTH);
  globalThis.crypto.getRandomValues(bytes);
  let code = "";
  for (let i = 0; i < INVITE_CODE_LENGTH; i += 1) {
    code += INVITE_CODE_ALPHABET[bytes[i] % INVITE_CODE_ALPHABET.length];
  }
  return code;
}

/** Trim and uppercase a user-supplied invite code. */
export function normalizeInviteCode(raw: string): string {
  return raw.trim().toUpperCase();
}

/** True when `code` is an exact 6-character code from `INVITE_CODE_ALPHABET`. */
export function isValidInviteCode(code: string): boolean {
  return INVITE_CODE_PATTERN.test(code);
}

/** True when `code` is a 6-character uppercase ASCII alphanumeric string (including `0/O/1/I`). */
export function isInviteCodeFormat(code: string): boolean {
  return INVITE_CODE_FORMAT_PATTERN.test(code);
}

/** Latest allowed `joinDeadline`: midpoint of `startsAt..endsAt`. */
export function computeMaxJoinDeadlineMs(
  startsAtMs: number,
  endsAtMs: number
): number {
  return startsAtMs + Math.floor((endsAtMs - startsAtMs) / 2);
}

export type LeagueScheduleValidationResult =
  | {
      ok: true;
      startsAtMs: number;
      joinDeadlineMs: number;
      endsAtMs: number;
    }
  | {
      ok: false;
      field: "startsAt" | "endsAt" | "joinDeadline";
      message: string;
    };

/**
 * Enforce league period rules:
 * - `startsAt < endsAt`
 * - when `nowMs` is supplied, `endsAt > nowMs` (never create already-ended leagues)
 * - `joinDeadline` defaults to `startsAt`
 * - `startsAt <= joinDeadline <= startsAt + Math.floor((endsAt - startsAt) / 2)`
 */
export function validateLeagueSchedule(input: {
  startsAtMs: number;
  endsAtMs: number;
  joinDeadlineMs?: number;
  nowMs?: number;
}): LeagueScheduleValidationResult {
  const { startsAtMs, endsAtMs } = input;
  if (!Number.isFinite(startsAtMs)) {
    return {
      ok: false,
      field: "startsAt",
      message: "유효한 리그 시작 시각이 필요합니다.",
    };
  }
  if (!Number.isFinite(endsAtMs)) {
    return {
      ok: false,
      field: "endsAt",
      message: "유효한 리그 종료 시각이 필요합니다.",
    };
  }
  if (startsAtMs >= endsAtMs) {
    return {
      ok: false,
      field: "endsAt",
      message: "리그 종료 시각은 시작 시각보다 늦어야 합니다.",
    };
  }
  if (
    input.nowMs !== undefined &&
    Number.isFinite(input.nowMs) &&
    endsAtMs <= input.nowMs
  ) {
    return {
      ok: false,
      field: "endsAt",
      message: "리그 종료 시각은 현재 시각보다 늦어야 합니다.",
    };
  }

  const joinDeadlineMs = input.joinDeadlineMs ?? startsAtMs;
  if (!Number.isFinite(joinDeadlineMs)) {
    return {
      ok: false,
      field: "joinDeadline",
      message: "유효한 참여 마감 시각이 필요합니다.",
    };
  }
  if (joinDeadlineMs < startsAtMs) {
    return {
      ok: false,
      field: "joinDeadline",
      message: "참여 마감 시각은 리그 시작 시각보다 빠를 수 없습니다.",
    };
  }
  const maxDeadlineMs = computeMaxJoinDeadlineMs(startsAtMs, endsAtMs);
  if (joinDeadlineMs > maxDeadlineMs) {
    return {
      ok: false,
      field: "joinDeadline",
      message: "참여 마감 시각은 리그 기간의 절반을 넘길 수 없습니다.",
    };
  }

  return { ok: true, startsAtMs, joinDeadlineMs, endsAtMs };
}

export interface LeagueOrderGuardInput {
  member: { kickedAt: Date | string | null } | null;
  league: {
    startsAt: Date | string;
    endsAt: Date | string;
    finalizedAt: Date | string | null;
    competitionScope: readonly string[];
  } | null;
  nowMs: number;
  verifiedLeagueId?: string | null;
}

export type LeagueOrderGuardResult =
  | { allowed: true }
  | {
      allowed: false;
      code: "FORBIDDEN" | "ORDER_GATE_REJECTED";
      message: string;
    };

/**
 * Shared guard for league-wallet orders (Postgres and file ledgers):
 * 1. Member and league must exist and member must not be kicked (403).
 * 2. League must not be finalized and `startsAt <= now < endsAt` (422, hard stop at `endsAt`).
 * 3. When `competitionScope` is non-empty, `verifiedLeagueId` must be present and
 *    normalize into that scope (422, fail-closed).
 */
export function evaluateLeagueOrderGuard(
  input: LeagueOrderGuardInput
): LeagueOrderGuardResult {
  if (!input.member || !input.league) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      message: "유효한 리그 멤버십을 찾을 수 없습니다.",
    };
  }
  if (input.member.kickedAt !== null) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      message: "강퇴된 리그 지갑으로는 거래할 수 없습니다.",
    };
  }
  if (input.league.finalizedAt !== null) {
    return {
      allowed: false,
      code: "ORDER_GATE_REJECTED",
      message: "정산이 완료된 리그에서는 거래할 수 없습니다.",
    };
  }

  const startsAtMs = toEpochMs(input.league.startsAt);
  const endsAtMs = toEpochMs(input.league.endsAt);
  if (input.nowMs < startsAtMs) {
    return {
      allowed: false,
      code: "ORDER_GATE_REJECTED",
      message: "아직 시작되지 않은 리그에서는 거래할 수 없습니다.",
    };
  }
  if (input.nowMs >= endsAtMs) {
    return {
      allowed: false,
      code: "ORDER_GATE_REJECTED",
      message: "종료된 리그에서는 거래할 수 없습니다.",
    };
  }

  if (input.league.competitionScope.length > 0) {
    const rawVerified = input.verifiedLeagueId?.trim() ?? "";
    const normalizedVerified = rawVerified
      ? normalizeCompetitionId(rawVerified)
      : "";
    const allowedSet = new Set(
      input.league.competitionScope.map((id) => normalizeCompetitionId(id))
    );
    if (!normalizedVerified || !allowedSet.has(normalizedVerified)) {
      return {
        allowed: false,
        code: "ORDER_GATE_REJECTED",
        message: "이 리그에서 허용된 대회의 선수만 거래할 수 있습니다.",
      };
    }
  }

  return { allowed: true };
}
