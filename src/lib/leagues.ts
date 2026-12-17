import type { Holding } from "../types/index.ts";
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

/**
 * Client refresh interval while a real match is live. The home match list and
 * live league rankings (`/leagues/[id]`) poll at this same cadence.
 */
export const LIVE_SCORE_REFRESH_MS = 60_000;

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
  /** Stored at finalization; null while the league runs or when not ranked. */
  finalRank?: number | null;
  finalTotalValue?: number | null;
  finalReturnPct?: number | null;
  /** Top-3 badge rank earned in this league, if any. */
  badgeRank?: number | null;
}

/**
 * One member row of a league ranking. Live rows value holdings at ranking
 * prices (`leagueValuationService`); finalized rows come from the stored
 * `final_*` columns, with `holdingsValue = totalValue - cashBalance`.
 */
export interface LeagueRankingEntry {
  userId: string;
  nickname: string;
  walletId: string;
  /** 1-based; null for members without a filled order ("거래 없음"). */
  rank: number | null;
  totalValue: number;
  returnPct: number;
  cashBalance: number;
  holdingsValue: number;
  firstFillAt: string | null;
  joinedAt: string;
  isOwner: boolean;
  isSelf: boolean;
  /** Granted top-3 badge rank; null until the league is finalized. */
  badgeRank: number | null;
}

export interface LeagueRankingView {
  /** Eligible members (`firstFillAt` set) in rank order. */
  rankings: LeagueRankingEntry[];
  /** Active members without a filled order, listed as "거래 없음". */
  unrankedMembers: LeagueRankingEntry[];
  /** A fixture that can move this ranking is live now (drives client polling). */
  hasLiveMatch: boolean;
  isFinalized: boolean;
  /** Valuation time: request time while live, `endsAt` once finalized. */
  rankingAsOf: string;
}

export interface UserBadgeItem {
  id: number;
  leagueId: string;
  leagueName: string;
  rank: number;
  grantedAt: string;
  endsAt: string;
  finalTotalValue: number | null;
  finalReturnPct: number | null;
}

/** Cash and open positions of one wallet, as read for valuation. */
export interface LeagueWalletSnapshot {
  walletId: string;
  userId: string;
  cashBalance: number;
  holdings: Record<string, Holding>;
}

export type FinalizeLeagueResult =
  | {
      status: "finalized";
      leagueId: string;
      finalizedAt: string;
      rankedCount: number;
      badgeCount: number;
    }
  | { status: "already_finalized"; leagueId: string }
  | { status: "not_ended"; leagueId: string }
  | { status: "not_found"; leagueId: string };

export interface LeagueFinalizationSummary {
  /** Leagues found ended and not finalized at the start of the run. */
  checked: number;
  finalized: number;
  /** Finalized meanwhile by a concurrent run (cron or lazy read). */
  alreadyFinalized: number;
  failed: number;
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

/**
 * `GET /api/leagues/[id]` fills the ranking fields; create and join responses
 * return empty ranking lists (clients read the detail route for rankings).
 */
export interface LeagueDetail extends LeagueSummary, LeagueRankingView {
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

/** Members ranked 1..3 at finalization earn a badge. */
export const LEAGUE_BADGE_MAX_RANK = 3;

export interface LeagueStandingsMemberInput {
  userId: string;
  nickname: string;
  walletId: string;
  joinedAt: string;
  firstFillAt: string | null;
  kickedAt: string | null;
  isOwner: boolean;
  isSelf: boolean;
  cashBalance: number;
  holdingsValue: number;
}

export interface LeagueStandings {
  rankings: LeagueRankingEntry[];
  unrankedMembers: LeagueRankingEntry[];
  /** Ranked members eligible for a top-3 badge, in rank order. */
  badgeWinners: Array<{ userId: string; walletId: string; rank: number }>;
}

/** Return vs `startingBalance` in percent, rounded to 2 decimals (0 when the start is not positive). */
export function computeLeagueReturnPct(
  totalValue: number,
  startingBalance: number
): number {
  if (!(startingBalance > 0)) return 0;
  return Number(
    (((totalValue - startingBalance) / startingBalance) * 100).toFixed(2)
  );
}

function compareIsoAsc(a: string, b: string): number {
  return toEpochMs(a) - toEpochMs(b);
}

function compareUserIdAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * League ranking (docs/superpowers/specs/2026-12-17-league-wallets-design.md,
 * League lifecycle):
 * - kicked members (`kickedAt` set) are left out entirely;
 * - `totalValue = round(cash + holdingsValue)`;
 * - members with `firstFillAt` are ranked by `totalValue` DESC, then earlier
 *   `firstFillAt`, then `userId` ASC, so ranks 1..N are always distinct;
 * - members without a fill are returned as unranked ("거래 없음") and never
 *   earn badges.
 * `badgeRank` stays null here; it is set only from granted badges.
 */
export function computeLeagueStandings(input: {
  startingBalance: number;
  members: readonly LeagueStandingsMemberInput[];
}): LeagueStandings {
  const toEntry = (m: LeagueStandingsMemberInput): LeagueRankingEntry => {
    const totalValue = Math.round(m.cashBalance + m.holdingsValue);
    return {
      userId: m.userId,
      nickname: m.nickname,
      walletId: m.walletId,
      rank: null,
      totalValue,
      returnPct: computeLeagueReturnPct(totalValue, input.startingBalance),
      cashBalance: m.cashBalance,
      holdingsValue: totalValue - m.cashBalance,
      firstFillAt: m.firstFillAt,
      joinedAt: m.joinedAt,
      isOwner: m.isOwner,
      isSelf: m.isSelf,
      badgeRank: null,
    };
  };

  const active = input.members.filter((m) => m.kickedAt === null);
  const rankings = active
    .filter((m) => m.firstFillAt !== null)
    .map(toEntry)
    .sort(
      (a, b) =>
        b.totalValue - a.totalValue ||
        compareIsoAsc(a.firstFillAt!, b.firstFillAt!) ||
        compareUserIdAsc(a.userId, b.userId)
    )
    .map((entry, idx) => ({ ...entry, rank: idx + 1 }));
  const unrankedMembers = active
    .filter((m) => m.firstFillAt === null)
    .map(toEntry)
    .sort(
      (a, b) =>
        compareIsoAsc(a.joinedAt, b.joinedAt) ||
        compareUserIdAsc(a.userId, b.userId)
    );

  return {
    rankings,
    unrankedMembers,
    badgeWinners: rankings
      .filter((e) => e.rank !== null && e.rank <= LEAGUE_BADGE_MAX_RANK)
      .map((e) => ({ userId: e.userId, walletId: e.walletId, rank: e.rank! })),
  };
}

export interface FinalizedStandingsMemberInput {
  userId: string;
  nickname: string;
  walletId: string;
  joinedAt: string;
  firstFillAt: string | null;
  isOwner: boolean;
  isSelf: boolean;
  /** Wallet cash; league wallets cannot trade after `endsAt`, so this is the cash at `endsAt`. */
  cashBalance: number;
  finalRank: number | null;
  finalTotalValue: number | null;
  finalReturnPct: number | null;
  badgeRank: number | null;
}

/**
 * Ranking of a finalized league from stored `final_*` values only; never
 * revalues holdings. Pass active (not kicked) members.
 */
export function buildFinalizedLeagueStandings(input: {
  startingBalance: number;
  members: readonly FinalizedStandingsMemberInput[];
}): Pick<LeagueStandings, "rankings" | "unrankedMembers"> {
  const toEntry = (m: FinalizedStandingsMemberInput): LeagueRankingEntry => {
    const totalValue = m.finalTotalValue ?? Math.round(m.cashBalance);
    return {
      userId: m.userId,
      nickname: m.nickname,
      walletId: m.walletId,
      rank: m.finalRank,
      totalValue,
      returnPct:
        m.finalReturnPct ??
        computeLeagueReturnPct(totalValue, input.startingBalance),
      cashBalance: m.cashBalance,
      holdingsValue: totalValue - m.cashBalance,
      firstFillAt: m.firstFillAt,
      joinedAt: m.joinedAt,
      isOwner: m.isOwner,
      isSelf: m.isSelf,
      badgeRank: m.badgeRank,
    };
  };
  return {
    rankings: input.members
      .filter((m) => m.finalRank !== null)
      .map(toEntry)
      .sort((a, b) => a.rank! - b.rank!),
    unrankedMembers: input.members
      .filter((m) => m.finalRank === null)
      .map(toEntry)
      .sort(
        (a, b) =>
          compareIsoAsc(a.joinedAt, b.joinedAt) ||
          compareUserIdAsc(a.userId, b.userId)
      ),
  };
}
