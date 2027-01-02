import crypto from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import {
  holdings,
  leagueMembers,
  leagues,
  userBadges,
  users,
  wallets,
  type DbLeague,
  type DbLeagueMember,
} from "../../db/schema.ts";
import { normalizeCompetitionId } from "../competitions.ts";
import {
  getDefaultLeagueValuationService,
  LeagueValuationPendingError,
  type LeagueValuationResult,
  type LeagueWalletValuator,
} from "../leagues/leagueValuationService.ts";
import type { RefreshPendingMatch } from "../leagues/pendingMatchRefresh.ts";
import {
  LEAGUE_STARTING_BALANCE,
  MAX_JOINED_ACTIVE_LEAGUES,
  MAX_OWNED_ACTIVE_LEAGUES,
  buildFinalizedLeagueStandings,
  computeLeagueStandings,
  deriveLeagueStatus,
  generateInviteCode,
  isValidInviteCode,
  normalizeInviteCode,
  toEpochMs,
  validateLeagueSchedule,
  type FinalizeLeagueResult,
  type LeagueDetail,
  type LeagueFinalizationSummary,
  type LeagueInvitePreview,
  type LeagueMemberItem,
  type LeagueRankingView,
  type LeagueSummary,
  type LeagueVisibility,
  type LeagueWalletSnapshot,
  type UserBadgeItem,
} from "../leagues.ts";
import {
  clearFileLeagueStoreForTesting,
  readFileLeagueStore,
  withFileLeagueLock,
  writeFileLeagueStore,
  type FileLeagueDiskPayload,
  type FileLeagueMemberRow,
  type FileLeagueRow,
} from "./fileLeagueStore.ts";
import {
  FileLedgerRepository,
  getGlobalDefaultFileLedgerRepository,
  mapDbHoldingRows,
  normalizeLedgerUserId,
} from "./ledgerRepository.ts";

const MAX_INVITE_CODE_RETRIES = 5;
const DEFAULT_PUBLIC_LEAGUES_LIMIT = 50;
const MAX_PUBLIC_LEAGUES_LIMIT = 100;

export type LeagueErrorCode =
  | "INVALID_INPUT"
  | "AUTH_REQUIRED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "UNPROCESSABLE";

export interface LeagueFailureResult {
  ok: false;
  code: LeagueErrorCode;
  message: string;
}

export interface CreateLeagueInput {
  ownerId: string;
  ownerNickname?: string;
  ownerEmail?: string;
  name: string;
  visibility: LeagueVisibility;
  competitionScope: string[];
  maxMembers: number;
  startsAt: Date;
  joinDeadline: Date;
  endsAt: Date;
  nowMs?: number;
}

export type CreateLeagueResult =
  | {
      ok: true;
      league: LeagueDetail;
      walletId: string;
    }
  | LeagueFailureResult;

export interface JoinLeagueInput {
  userId: string;
  nickname?: string;
  email?: string;
  leagueId?: string;
  inviteCode?: string;
  nowMs?: number;
}

export type JoinLeagueResult =
  | {
      ok: true;
      league: LeagueDetail;
      walletId: string;
    }
  | LeagueFailureResult;

export interface KickMemberInput {
  leagueId: string;
  actorId: string;
  targetUserId: string;
  nowMs?: number;
}

export type KickMemberResult =
  | {
      ok: true;
      leagueId: string;
      kickedUserId: string;
      walletId: string;
      kickedAt: string;
    }
  | LeagueFailureResult;

export type GetLeagueDetailResult =
  | { ok: true; league: LeagueDetail }
  | LeagueFailureResult;

export type GetLeagueInvitePreviewResult =
  | { ok: true; preview: LeagueInvitePreview }
  | LeagueFailureResult;

export interface LeagueRepository {
  readonly kind: "file" | "postgres";
  createLeague(input: CreateLeagueInput): Promise<CreateLeagueResult>;
  joinLeague(input: JoinLeagueInput): Promise<JoinLeagueResult>;
  kickMember(input: KickMemberInput): Promise<KickMemberResult>;
  listPublicLeagues(nowMs?: number, limit?: number): Promise<LeagueSummary[]>;
  listMyLeagues(userId: string, nowMs?: number): Promise<LeagueSummary[]>;
  /**
   * League detail with its ranking. Private-league access (401/403) is checked
   * before anything else; an ended league that is not finalized yet is
   * finalized first (fallback for a missed cron), and shows the live ranking
   * while a match has no settled result for that. Finalized leagues render
   * from stored `final_*` values only. `valuator` defaults to
   * `getDefaultLeagueValuationService()`.
   */
  getLeagueDetail(
    leagueId: string,
    viewerUserId: string | null,
    nowMs?: number,
    valuator?: LeagueWalletValuator
  ): Promise<GetLeagueDetailResult>;
  getLeagueInvitePreview(
    inviteCode: string,
    viewerUserId: string | null,
    nowMs?: number
  ): Promise<GetLeagueInvitePreviewResult>;
  /**
   * Store final ranks valued as of `endsAt`, grant top-3 badges, and set
   * `finalizedAt`, atomically. Idempotent: concurrent or repeated calls
   * return `already_finalized`. Locks the league row, then member wallets in
   * `wallets.id` ascending order.
   */
  finalizeLeague(
    leagueId: string,
    valuator: LeagueWalletValuator,
    nowMs?: number
  ): Promise<FinalizeLeagueResult>;
  /**
   * Finalize every ended, unfinalized league; one failure never blocks the rest. A league that
   * waits for a match is tried once more when `refreshMatch` loads new data of that match.
   */
  finalizeDueLeagues(
    valuator: LeagueWalletValuator,
    nowMs?: number,
    refreshMatch?: RefreshPendingMatch
  ): Promise<LeagueFinalizationSummary>;
  /** Badges of `userId`, newest first. */
  listUserBadges(userId: string): Promise<UserBadgeItem[]>;
}

/** Ranking fields of create/join responses, which skip valuation. */
function unvaluedRankingView(nowMs: number): LeagueRankingView {
  return {
    rankings: [],
    unrankedMembers: [],
    hasLiveMatch: false,
    isFinalized: false,
    rankingAsOf: new Date(nowMs).toISOString(),
  };
}

function nullableNumber(value: number | null | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function warnPending(leagueId: string, err: LeagueValuationPendingError): void {
  console.warn(`[leagues] ${leagueId} is not finalized yet: ${err.message}`);
}

/** A reader then gets the live ranking, and the next cron run tries again. */
async function finalizeUnlessPending(finalize: () => Promise<unknown>): Promise<void> {
  try {
    await finalize();
  } catch (err) {
    if (!(err instanceof LeagueValuationPendingError)) throw err;
  }
}

/** Orders stop at `ends_at`, so wallets hardly ever change while an ended league is valued. */
const MAX_FINALIZATION_ATTEMPTS = 3;

/** Wallets of `members`, in the order of every multi-wallet lock. */
function toWalletIds(members: readonly DbLeagueMember[]): string[] {
  return Array.from(new Set(members.map((m) => m.walletId))).sort(compareIdAsc);
}

/** What the value of the holdings depends on. */
function toHoldingsKey(snapshots: readonly LeagueWalletSnapshot[]): string {
  return JSON.stringify(
    snapshots.map(({ walletId, holdings: held }) => [
      walletId,
      Object.values(held)
        .map(({ playerId, quantity }) => [playerId, quantity] as const)
        .sort(([a], [b]) => compareIdAsc(a, b)),
    ])
  );
}

/** How often `scripts/supabaseCron.sql` runs the finalization. */
const FINALIZATION_INTERVAL_MS = 5 * 60_000;

/**
 * `refreshMatch` runs between two attempts, when no lock or transaction is held. It serves only
 * a few matches per run, so each run starts with another league: one whose match stays without
 * a result must not keep the others waiting for good.
 */
async function finalizeEach(
  dueIds: readonly string[],
  nowMs: number,
  finalize: (leagueId: string) => Promise<FinalizeLeagueResult>,
  refreshMatch: RefreshPendingMatch | undefined
): Promise<LeagueFinalizationSummary> {
  const sortedIds = [...dueIds].sort(compareIdAsc);
  const start = Math.floor(nowMs / FINALIZATION_INTERVAL_MS) % Math.max(1, sortedIds.length);
  const leagueIds = [...sortedIds.slice(start), ...sortedIds.slice(0, start)];
  const summary: LeagueFinalizationSummary = {
    checked: leagueIds.length,
    finalized: 0,
    alreadyFinalized: 0,
    failed: 0,
  };
  const finalizeOrRefresh = async (id: string): Promise<FinalizeLeagueResult> => {
    const requestedIds = new Set<string>();
    for (;;) {
      try {
        return await finalize(id);
      } catch (err) {
        if (!(err instanceof LeagueValuationPendingError) || requestedIds.has(err.matchId)) throw err;
        requestedIds.add(err.matchId);
        if (!(await refreshMatch?.(err.matchId))) throw err;
      }
    }
  };
  for (const id of leagueIds) {
    try {
      const { status } = await finalizeOrRefresh(id);
      if (status === "finalized") summary.finalized += 1;
      else if (status === "already_finalized") summary.alreadyFinalized += 1;
    } catch (err) {
      summary.failed += 1;
      if (err instanceof LeagueValuationPendingError) warnPending(id, err);
    }
  }
  return summary;
}

function compareIdAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type LeagueRankingMode = "none" | "stored" | { valuator: LeagueWalletValuator };

function generateLeagueId(): string {
  return `lg-${crypto.randomUUID()}`;
}

function generateLeagueWalletId(): string {
  return `w-${crypto.randomUUID()}`;
}

function defaultEmailForUser(normalizedUserId: string): string {
  const safeLocal =
    normalizedUserId.replace(/[^a-z0-9._+-]/g, "_") || "trader";
  return `${safeLocal}@pitchtrade.local`;
}

function normalizeScope(scope: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of scope) {
    const id = normalizeCompetitionId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function clampPublicLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_PUBLIC_LEAGUES_LIMIT;
  }
  return Math.max(1, Math.min(MAX_PUBLIC_LEAGUES_LIMIT, Math.floor(limit)));
}

class LeagueRollbackError extends Error {
  readonly code: LeagueErrorCode;

  constructor(code: LeagueErrorCode, message: string) {
    super(message);
    this.name = "LeagueRollbackError";
    this.code = code;
  }
}

type LeagueExecutor = Pick<PitchTradeDb, "select" | "insert" | "update" | "delete">;

function dbLeagueToSummary(params: {
  row: DbLeague;
  memberCount: number;
  nowMs: number;
  ownerNickname?: string;
  includeInviteCode?: boolean;
  memberExtras?: {
    walletId: string;
    walletCashBalance: number;
    firstFillAt: Date | null;
    isOwner: boolean;
    finalRank: number | null;
    finalTotalValue: number | null;
    finalReturnPct: number | null;
    badgeRank: number | null;
  };
}): LeagueSummary {
  const { row, memberCount, nowMs } = params;
  return {
    id: row.id,
    name: row.name,
    ownerId: row.ownerId,
    ...(params.ownerNickname ? { ownerNickname: params.ownerNickname } : {}),
    visibility: row.visibility,
    competitionScope: Array.isArray(row.competitionScope)
      ? [...row.competitionScope]
      : [],
    startingBalance: Number(row.startingBalance),
    maxMembers: row.maxMembers,
    memberCount,
    startsAt: row.startsAt.toISOString(),
    joinDeadline: row.joinDeadline.toISOString(),
    endsAt: row.endsAt.toISOString(),
    finalizedAt: row.finalizedAt ? row.finalizedAt.toISOString() : null,
    status: deriveLeagueStatus(row, nowMs),
    createdAt: row.createdAt.toISOString(),
    ...(params.includeInviteCode ? { inviteCode: row.inviteCode } : {}),
    ...(params.memberExtras
      ? {
          walletId: params.memberExtras.walletId,
          walletCashBalance: params.memberExtras.walletCashBalance,
          firstFillAt: params.memberExtras.firstFillAt
            ? params.memberExtras.firstFillAt.toISOString()
            : null,
          isOwner: params.memberExtras.isOwner,
          finalRank: params.memberExtras.finalRank,
          finalTotalValue: params.memberExtras.finalTotalValue,
          finalReturnPct: params.memberExtras.finalReturnPct,
          badgeRank: params.memberExtras.badgeRank,
        }
      : {}),
  };
}

function fileLeagueToSummary(params: {
  row: FileLeagueRow;
  memberCount: number;
  nowMs: number;
  ownerNickname?: string;
  includeInviteCode?: boolean;
  memberExtras?: {
    walletId: string;
    walletCashBalance: number;
    firstFillAt: string | null;
    isOwner: boolean;
    finalRank: number | null;
    finalTotalValue: number | null;
    finalReturnPct: number | null;
    badgeRank: number | null;
  };
}): LeagueSummary {
  const { row, memberCount, nowMs } = params;
  return {
    id: row.id,
    name: row.name,
    ownerId: row.ownerId,
    ...(params.ownerNickname ? { ownerNickname: params.ownerNickname } : {}),
    visibility: row.visibility,
    competitionScope: [...row.competitionScope],
    startingBalance: row.startingBalance,
    maxMembers: row.maxMembers,
    memberCount,
    startsAt: row.startsAt,
    joinDeadline: row.joinDeadline,
    endsAt: row.endsAt,
    finalizedAt: row.finalizedAt,
    status: deriveLeagueStatus(row, nowMs),
    createdAt: row.createdAt,
    ...(params.includeInviteCode ? { inviteCode: row.inviteCode } : {}),
    ...(params.memberExtras
      ? {
          walletId: params.memberExtras.walletId,
          walletCashBalance: params.memberExtras.walletCashBalance,
          firstFillAt: params.memberExtras.firstFillAt,
          isOwner: params.memberExtras.isOwner,
          finalRank: params.memberExtras.finalRank,
          finalTotalValue: params.memberExtras.finalTotalValue,
          finalReturnPct: params.memberExtras.finalReturnPct,
          badgeRank: params.memberExtras.badgeRank,
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// 1. PostgreSQL + Drizzle ORM Repository
// ---------------------------------------------------------------------------

/**
 * Queries stay within `MemoryDrizzleDb`'s supported subset (no `COUNT(*)` or
 * `OR` predicates): active counts use `.select({ id }).from(...).where(...)`
 * plus `.length`.
 */
export class PostgresLeagueRepository implements LeagueRepository {
  readonly kind = "postgres" as const;
  private readonly db: PitchTradeDb;
  private readonly codeGenerator: () => string;

  constructor(
    db: PitchTradeDb,
    options?: {
      /** Override invite-code generator for deterministic collision tests. */
      generateCode?: () => string;
    }
  ) {
    this.db = db;
    this.codeGenerator = options?.generateCode ?? generateInviteCode;
  }

  private async ensureUserRow(
    exec: LeagueExecutor,
    input: { userId: string; nickname?: string; email?: string }
  ): Promise<string> {
    const normalizedId = normalizeLedgerUserId(input.userId);
    const nickname = input.nickname?.trim() || input.userId.trim();
    const email =
      input.email?.trim().toLowerCase() || defaultEmailForUser(normalizedId);

    // Never update existing rows.
    await exec
      .insert(users)
      .values({ id: normalizedId, email, nickname })
      .onConflictDoNothing({ target: users.id });

    return normalizedId;
  }

  private async countActiveOwnedLeagues(
    exec: LeagueExecutor,
    normalizedUserId: string,
    nowDate: Date
  ): Promise<number> {
    const rows = await exec
      .select({ id: leagues.id })
      .from(leagues)
      .where(
        and(
          eq(leagues.ownerId, normalizedUserId),
          isNull(leagues.finalizedAt),
          gt(leagues.endsAt, nowDate)
        )
      );
    return rows.length;
  }

  private async countActiveJoinedLeagues(
    exec: LeagueExecutor,
    normalizedUserId: string,
    nowDate: Date
  ): Promise<number> {
    const rows = await exec
      .select({ id: leagueMembers.id })
      .from(leagueMembers)
      .innerJoin(leagues, eq(leagueMembers.leagueId, leagues.id))
      .where(
        and(
          eq(leagueMembers.userId, normalizedUserId),
          isNull(leagueMembers.kickedAt),
          isNull(leagues.finalizedAt),
          gt(leagues.endsAt, nowDate)
        )
      );
    return rows.length;
  }

  private async fetchNicknamesByUserId(
    exec: LeagueExecutor,
    userIds: readonly string[]
  ): Promise<Map<string, string>> {
    const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
    const map = new Map<string, string>();
    if (uniqueIds.length === 0) return map;
    const rows = await exec
      .select({ id: users.id, nickname: users.nickname })
      .from(users)
      .where(inArray(users.id, uniqueIds));
    for (const row of rows) {
      map.set(row.id, row.nickname);
    }
    return map;
  }

  private async selectActiveMembers(
    exec: LeagueExecutor,
    leagueId: string
  ): Promise<DbLeagueMember[]> {
    return exec
      .select()
      .from(leagueMembers)
      .where(
        and(eq(leagueMembers.leagueId, leagueId), isNull(leagueMembers.kickedAt))
      )
      .orderBy(asc(leagueMembers.joinedAt));
  }

  private async fetchBadgeRanksByUser(
    exec: LeagueExecutor,
    leagueId: string
  ): Promise<Map<string, number>> {
    const rows = await exec
      .select({ userId: userBadges.userId, rank: userBadges.rank })
      .from(userBadges)
      .where(eq(userBadges.leagueId, leagueId));
    return new Map(rows.map((row) => [row.userId, row.rank]));
  }

  /** Wallet snapshots for valuation, in `walletIds` order (missing wallets skipped). */
  private async readWalletSnapshots(
    exec: LeagueExecutor,
    walletIds: readonly string[]
  ): Promise<LeagueWalletSnapshot[]> {
    if (walletIds.length === 0) return [];
    const [walletRows, holdingRows] = await Promise.all([
      exec
        .select({
          id: wallets.id,
          userId: wallets.userId,
          cashBalance: wallets.cashBalance,
        })
        .from(wallets)
        .where(inArray(wallets.id, [...walletIds])),
      exec.select().from(holdings).where(inArray(holdings.walletId, [...walletIds])),
    ]);
    const walletById = new Map(walletRows.map((w) => [w.id, w]));
    const out: LeagueWalletSnapshot[] = [];
    for (const walletId of walletIds) {
      const wallet = walletById.get(walletId);
      if (!wallet) continue;
      out.push({
        walletId,
        userId: wallet.userId,
        cashBalance: Number(wallet.cashBalance),
        holdings: mapDbHoldingRows(holdingRows.filter((h) => h.walletId === walletId)),
      });
    }
    return out;
  }

  private async buildRankingView(
    exec: LeagueExecutor,
    leagueRow: DbLeague,
    sortedMembers: readonly DbLeagueMember[],
    normalizedViewer: string | null,
    nicknames: ReadonlyMap<string, string>,
    mode: LeagueRankingMode,
    nowMs: number
  ): Promise<LeagueRankingView> {
    if (mode === "none") return unvaluedRankingView(nowMs);
    const startingBalance = Number(leagueRow.startingBalance);
    const snapshots = await this.readWalletSnapshots(
      exec,
      sortedMembers.map((m) => m.walletId)
    );
    const cashByWallet = new Map(snapshots.map((w) => [w.walletId, w.cashBalance]));
    const base = (m: DbLeagueMember) => ({
      userId: m.userId,
      nickname: nicknames.get(m.userId) ?? m.userId,
      walletId: m.walletId,
      joinedAt: m.joinedAt.toISOString(),
      firstFillAt: m.firstFillAt ? m.firstFillAt.toISOString() : null,
      isOwner: m.userId === leagueRow.ownerId,
      isSelf: normalizedViewer !== null && m.userId === normalizedViewer,
      cashBalance: cashByWallet.get(m.walletId) ?? startingBalance,
    });

    if (mode === "stored") {
      const badgeRanks = await this.fetchBadgeRanksByUser(exec, leagueRow.id);
      const standings = buildFinalizedLeagueStandings({
        startingBalance,
        members: sortedMembers.map((m) => ({
          ...base(m),
          finalRank: m.finalRank ?? null,
          finalTotalValue: nullableNumber(m.finalTotalValue),
          finalReturnPct: nullableNumber(m.finalReturnPct),
          badgeRank: badgeRanks.get(m.userId) ?? null,
        })),
      });
      return {
        ...standings,
        hasLiveMatch: false,
        isFinalized: true,
        rankingAsOf: leagueRow.endsAt.toISOString(),
      };
    }

    const valuation = await mode.valuator.valueWalletsLive(nowMs, {
      wallets: snapshots,
      competitionScope: leagueRow.competitionScope,
    });
    const standings = computeLeagueStandings({
      startingBalance,
      members: sortedMembers.map((m) => ({
        ...base(m),
        kickedAt: null,
        holdingsValue: valuation.holdingsValueByWalletId.get(m.walletId) ?? 0,
      })),
    });
    return {
      rankings: standings.rankings,
      unrankedMembers: standings.unrankedMembers,
      hasLiveMatch: valuation.hasLiveMatch,
      isFinalized: false,
      rankingAsOf: new Date(nowMs).toISOString(),
    };
  }

  private async buildLeagueDetail(
    exec: LeagueExecutor,
    leagueRow: DbLeague,
    activeMembers: readonly DbLeagueMember[],
    viewerUserId: string | null,
    nowMs: number,
    rankingMode: LeagueRankingMode = "none"
  ): Promise<LeagueDetail> {
    const normalizedViewer = viewerUserId
      ? normalizeLedgerUserId(viewerUserId)
      : null;
    const viewerMember = normalizedViewer
      ? activeMembers.find((m) => m.userId === normalizedViewer) ?? null
      : null;

    const nicknames = await this.fetchNicknamesByUserId(exec, [
      leagueRow.ownerId,
      ...activeMembers.map((m) => m.userId),
    ]);

    let viewerCashBalance: number | null = null;
    if (viewerMember) {
      const walletRows = await exec
        .select({ id: wallets.id, cashBalance: wallets.cashBalance })
        .from(wallets)
        .where(eq(wallets.id, viewerMember.walletId))
        .limit(1);
      viewerCashBalance = walletRows[0]
        ? Number(walletRows[0].cashBalance)
        : null;
    }

    const sortedMembers = [...activeMembers].sort(
      (a, b) => a.joinedAt.getTime() - b.joinedAt.getTime()
    );
    const members: LeagueMemberItem[] = sortedMembers.map((m) => ({
      userId: m.userId,
      nickname: nicknames.get(m.userId) ?? m.userId,
      joinedAt: m.joinedAt.toISOString(),
      firstFillAt: m.firstFillAt ? m.firstFillAt.toISOString() : null,
      isOwner: m.userId === leagueRow.ownerId,
      isSelf: normalizedViewer !== null && m.userId === normalizedViewer,
      finalRank: m.finalRank ?? null,
      finalTotalValue: nullableNumber(m.finalTotalValue),
      finalReturnPct: nullableNumber(m.finalReturnPct),
    }));

    const rankingView = await this.buildRankingView(
      exec,
      leagueRow,
      sortedMembers,
      normalizedViewer,
      nicknames,
      rankingMode,
      nowMs
    );
    const viewerBadgeRank =
      [...rankingView.rankings, ...rankingView.unrankedMembers].find(
        (e) => e.isSelf
      )?.badgeRank ?? null;

    const summary = dbLeagueToSummary({
      row: leagueRow,
      memberCount: activeMembers.length,
      nowMs,
      ownerNickname: nicknames.get(leagueRow.ownerId),
      includeInviteCode: true,
      ...(viewerMember && viewerCashBalance !== null
        ? {
            memberExtras: {
              walletId: viewerMember.walletId,
              walletCashBalance: viewerCashBalance,
              firstFillAt: viewerMember.firstFillAt,
              isOwner: viewerMember.userId === leagueRow.ownerId,
              finalRank: viewerMember.finalRank ?? null,
              finalTotalValue: nullableNumber(viewerMember.finalTotalValue),
              finalReturnPct: nullableNumber(viewerMember.finalReturnPct),
              badgeRank: viewerBadgeRank,
            },
          }
        : {}),
    });

    return {
      ...summary,
      ...rankingView,
      inviteCode: leagueRow.inviteCode,
      isOwner:
        normalizedViewer !== null && leagueRow.ownerId === normalizedViewer,
      isMember: viewerMember !== null,
      myWalletId: viewerMember ? viewerMember.walletId : null,
      myWalletCashBalance: viewerCashBalance,
      myFirstFillAt: viewerMember?.firstFillAt
        ? viewerMember.firstFillAt.toISOString()
        : null,
      members,
    };
  }

  async createLeague(input: CreateLeagueInput): Promise<CreateLeagueResult> {
    const nowMs = input.nowMs ?? Date.now();
    const schedule = validateLeagueSchedule({
      startsAtMs: input.startsAt.getTime(),
      endsAtMs: input.endsAt.getTime(),
      joinDeadlineMs: input.joinDeadline.getTime(),
      nowMs,
    });
    if (!schedule.ok) {
      return { ok: false, code: "INVALID_INPUT", message: schedule.message };
    }

    const nowDate = new Date(nowMs);
    const scope = normalizeScope(input.competitionScope);

    try {
      return await this.db.transaction(async (tx) => {
        const normalizedOwnerId = await this.ensureUserRow(tx, {
          userId: input.ownerId,
          nickname: input.ownerNickname,
          email: input.ownerEmail,
        });

        const ownedCount = await this.countActiveOwnedLeagues(
          tx,
          normalizedOwnerId,
          nowDate
        );
        if (ownedCount >= MAX_OWNED_ACTIVE_LEAGUES) {
          throw new LeagueRollbackError(
            "CONFLICT",
            `진행 중이거나 모집 중인 리그는 최대 ${MAX_OWNED_ACTIVE_LEAGUES}개까지 생성할 수 있습니다.`
          );
        }

        const joinedCount = await this.countActiveJoinedLeagues(
          tx,
          normalizedOwnerId,
          nowDate
        );
        if (joinedCount >= MAX_JOINED_ACTIVE_LEAGUES) {
          throw new LeagueRollbackError(
            "CONFLICT",
            `진행 중이거나 모집 중인 리그는 최대 ${MAX_JOINED_ACTIVE_LEAGUES}개까지 참여할 수 있습니다.`
          );
        }

        // `onConflictDoNothing` keeps the Postgres transaction alive across invite-code retries.
        let createdLeague: DbLeague | null = null;
        for (let attempt = 0; attempt < MAX_INVITE_CODE_RETRIES; attempt += 1) {
          const candidateCode = normalizeInviteCode(this.codeGenerator());
          const inserted = await tx
            .insert(leagues)
            .values({
              id: generateLeagueId(),
              name: input.name.trim(),
              ownerId: normalizedOwnerId,
              inviteCode: candidateCode,
              visibility: input.visibility,
              competitionScope: scope,
              startingBalance: LEAGUE_STARTING_BALANCE,
              maxMembers: input.maxMembers,
              startsAt: new Date(schedule.startsAtMs),
              joinDeadline: new Date(schedule.joinDeadlineMs),
              endsAt: new Date(schedule.endsAtMs),
              finalizedAt: null,
              createdAt: nowDate,
            })
            .onConflictDoNothing({ target: leagues.inviteCode })
            .returning();
          if (inserted[0]) {
            createdLeague = inserted[0];
            break;
          }
        }

        if (!createdLeague) {
          throw new LeagueRollbackError(
            "CONFLICT",
            "초대 코드 생성에 실패했습니다. 잠시 후 다시 시도해주세요."
          );
        }

        const walletId = generateLeagueWalletId();
        await tx.insert(wallets).values({
          id: walletId,
          userId: normalizedOwnerId,
          type: "league",
          leagueId: createdLeague.id,
          cashBalance: LEAGUE_STARTING_BALANCE,
          createdAt: nowDate,
        });

        const insertedMembers = await tx
          .insert(leagueMembers)
          .values({
            leagueId: createdLeague.id,
            userId: normalizedOwnerId,
            walletId,
            joinedAt: nowDate,
            kickedAt: null,
            firstFillAt: null,
          })
          .returning();

        const detail = await this.buildLeagueDetail(
          tx,
          createdLeague,
          insertedMembers,
          normalizedOwnerId,
          nowMs
        );
        return { ok: true, league: detail, walletId };
      });
    } catch (err: unknown) {
      if (err instanceof LeagueRollbackError) {
        return { ok: false, code: err.code, message: err.message };
      }
      throw err;
    }
  }

  async joinLeague(input: JoinLeagueInput): Promise<JoinLeagueResult> {
    const cleanLeagueId = input.leagueId?.trim() || undefined;
    const cleanInviteCode = input.inviteCode
      ? normalizeInviteCode(input.inviteCode)
      : undefined;
    if (!cleanLeagueId && !cleanInviteCode) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: "초대 코드 또는 리그 ID가 필요합니다.",
      };
    }
    if (!cleanLeagueId && cleanInviteCode && !isValidInviteCode(cleanInviteCode)) {
      return { ok: false, code: "NOT_FOUND", message: "리그를 찾을 수 없습니다." };
    }

    const nowMs = input.nowMs ?? Date.now();
    const nowDate = new Date(nowMs);

    try {
      return await this.db.transaction(async (tx) => {
        const normalizedUserId = await this.ensureUserRow(tx, {
          userId: input.userId,
          nickname: input.nickname,
          email: input.email,
        });

        // 1. Lock the target league row (`FOR UPDATE`) so concurrent joins cannot exceed `max_members`.
        const lockedLeagues = cleanLeagueId
          ? await tx
              .select()
              .from(leagues)
              .where(eq(leagues.id, cleanLeagueId))
              .for("update")
          : await tx
              .select()
              .from(leagues)
              .where(eq(leagues.inviteCode, cleanInviteCode!))
              .for("update");
        const league = lockedLeagues[0];
        if (!league) {
          throw new LeagueRollbackError("NOT_FOUND", "리그를 찾을 수 없습니다.");
        }
        if (
          cleanLeagueId &&
          cleanInviteCode &&
          league.inviteCode !== cleanInviteCode
        ) {
          throw new LeagueRollbackError(
            "FORBIDDEN",
            "초대 코드가 일치하지 않습니다."
          );
        }
        if (league.visibility === "private" && !cleanInviteCode) {
          throw new LeagueRollbackError(
            "FORBIDDEN",
            "비공개 리그는 초대 코드로만 참여할 수 있습니다."
          );
        }

        // 2. Enforce lifecycle & joinDeadline
        if (league.finalizedAt !== null || nowMs >= league.endsAt.getTime()) {
          throw new LeagueRollbackError(
            "UNPROCESSABLE",
            "이미 종료된 리그에는 참여할 수 없습니다."
          );
        }
        if (nowMs >= league.joinDeadline.getTime()) {
          throw new LeagueRollbackError(
            "UNPROCESSABLE",
            "참여 마감 시각이 지나 참여할 수 없습니다."
          );
        }

        // 3. Reject kicked users (403) and already-active members (409)
        const existingRows = await tx
          .select()
          .from(leagueMembers)
          .where(
            and(
              eq(leagueMembers.leagueId, league.id),
              eq(leagueMembers.userId, normalizedUserId)
            )
          )
          .limit(1);
        const existing = existingRows[0];
        if (existing) {
          if (existing.kickedAt !== null) {
            throw new LeagueRollbackError(
              "FORBIDDEN",
              "강퇴된 리그에는 다시 참여할 수 없습니다."
            );
          }
          throw new LeagueRollbackError("CONFLICT", "이미 참여 중인 리그입니다.");
        }

        // 4. Enforce league capacity (`kicked_at IS NULL`)
        const activeMembers = await tx
          .select()
          .from(leagueMembers)
          .where(
            and(
              eq(leagueMembers.leagueId, league.id),
              isNull(leagueMembers.kickedAt)
            )
          );
        if (activeMembers.length >= league.maxMembers) {
          throw new LeagueRollbackError("CONFLICT", "리그 정원이 가득 찼습니다.");
        }

        // 5. Enforce per-user active joined league cap
        const userActiveJoinedCount = await this.countActiveJoinedLeagues(
          tx,
          normalizedUserId,
          nowDate
        );
        if (userActiveJoinedCount >= MAX_JOINED_ACTIVE_LEAGUES) {
          throw new LeagueRollbackError(
            "CONFLICT",
            `진행 중이거나 모집 중인 리그는 최대 ${MAX_JOINED_ACTIVE_LEAGUES}개까지 참여할 수 있습니다.`
          );
        }

        // 6. Create the member's league wallet and membership row
        const walletId = generateLeagueWalletId();
        await tx.insert(wallets).values({
          id: walletId,
          userId: normalizedUserId,
          type: "league",
          leagueId: league.id,
          cashBalance: Number(league.startingBalance),
          createdAt: nowDate,
        });

        const insertedMembers = await tx
          .insert(leagueMembers)
          .values({
            leagueId: league.id,
            userId: normalizedUserId,
            walletId,
            joinedAt: nowDate,
            kickedAt: null,
            firstFillAt: null,
          })
          .returning();

        const detail = await this.buildLeagueDetail(
          tx,
          league,
          [...activeMembers, ...insertedMembers],
          normalizedUserId,
          nowMs
        );
        return { ok: true, league: detail, walletId };
      });
    } catch (err: unknown) {
      if (err instanceof LeagueRollbackError) {
        return { ok: false, code: err.code, message: err.message };
      }
      throw err;
    }
  }

  async kickMember(input: KickMemberInput): Promise<KickMemberResult> {
    const cleanLeagueId = input.leagueId.trim();
    const normalizedActorId = normalizeLedgerUserId(input.actorId);
    const normalizedTargetId = normalizeLedgerUserId(input.targetUserId);
    const nowMs = input.nowMs ?? Date.now();
    const nowDate = new Date(nowMs);

    try {
      return await this.db.transaction(async (tx) => {
        const leagueRows = await tx
          .select()
          .from(leagues)
          .where(eq(leagues.id, cleanLeagueId))
          .limit(1);
        const league = leagueRows[0];
        if (!league) {
          throw new LeagueRollbackError("NOT_FOUND", "리그를 찾을 수 없습니다.");
        }
        if (league.ownerId !== normalizedActorId) {
          throw new LeagueRollbackError(
            "FORBIDDEN",
            "리그 방장만 멤버를 강퇴할 수 있습니다."
          );
        }
        if (normalizedTargetId === normalizedActorId) {
          throw new LeagueRollbackError(
            "INVALID_INPUT",
            "방장은 자기 자신을 강퇴할 수 없습니다."
          );
        }
        if (league.finalizedAt !== null) {
          throw new LeagueRollbackError(
            "UNPROCESSABLE",
            "정산이 완료된 리그에서는 멤버를 강퇴할 수 없습니다."
          );
        }

        const memberRows = await tx
          .select()
          .from(leagueMembers)
          .where(
            and(
              eq(leagueMembers.leagueId, league.id),
              eq(leagueMembers.userId, normalizedTargetId)
            )
          )
          .limit(1);
        const member = memberRows[0];
        if (!member) {
          throw new LeagueRollbackError(
            "NOT_FOUND",
            "해당 리그의 멤버를 찾을 수 없습니다."
          );
        }
        if (member.kickedAt !== null) {
          throw new LeagueRollbackError("CONFLICT", "이미 강퇴된 멤버입니다.");
        }

        // Lock target's wallet row (`FOR UPDATE`) to serialize against concurrent orders.
        await tx
          .select()
          .from(wallets)
          .where(eq(wallets.id, member.walletId))
          .for("update");

        const updated = await tx
          .update(leagueMembers)
          .set({ kickedAt: nowDate })
          .where(
            and(
              eq(leagueMembers.id, member.id),
              isNull(leagueMembers.kickedAt)
            )
          )
          .returning();
        if (updated.length === 0) {
          throw new LeagueRollbackError("CONFLICT", "이미 강퇴된 멤버입니다.");
        }

        return {
          ok: true,
          leagueId: league.id,
          kickedUserId: normalizedTargetId,
          walletId: member.walletId,
          kickedAt: nowDate.toISOString(),
        };
      });
    } catch (err: unknown) {
      if (err instanceof LeagueRollbackError) {
        return { ok: false, code: err.code, message: err.message };
      }
      throw err;
    }
  }

  async listPublicLeagues(
    nowMs: number = Date.now(),
    limit?: number
  ): Promise<LeagueSummary[]> {
    const safeLimit = clampPublicLimit(limit);
    const leagueRows = await this.db
      .select()
      .from(leagues)
      .where(eq(leagues.visibility, "public"))
      .orderBy(desc(leagues.createdAt))
      .limit(safeLimit);

    if (leagueRows.length === 0) return [];

    const leagueIds = leagueRows.map((l) => l.id);
    const [activeMemberRows, nicknames] = await Promise.all([
      this.db
        .select({ leagueId: leagueMembers.leagueId })
        .from(leagueMembers)
        .where(
          and(
            inArray(leagueMembers.leagueId, leagueIds),
            isNull(leagueMembers.kickedAt)
          )
        ),
      this.fetchNicknamesByUserId(
        this.db,
        leagueRows.map((l) => l.ownerId)
      ),
    ]);

    const countByLeague = new Map<string, number>();
    for (const row of activeMemberRows) {
      countByLeague.set(row.leagueId, (countByLeague.get(row.leagueId) ?? 0) + 1);
    }

    return leagueRows.map((row) =>
      dbLeagueToSummary({
        row,
        memberCount: countByLeague.get(row.id) ?? 0,
        nowMs,
        ownerNickname: nicknames.get(row.ownerId),
        includeInviteCode: true,
      })
    );
  }

  async listMyLeagues(
    userId: string,
    nowMs: number = Date.now()
  ): Promise<LeagueSummary[]> {
    const normalizedUserId = normalizeLedgerUserId(userId);
    const myMembers = await this.db
      .select()
      .from(leagueMembers)
      .where(
        and(
          eq(leagueMembers.userId, normalizedUserId),
          isNull(leagueMembers.kickedAt)
        )
      )
      .orderBy(desc(leagueMembers.joinedAt));

    if (myMembers.length === 0) return [];

    const leagueIds = myMembers.map((m) => m.leagueId);
    const walletIds = myMembers.map((m) => m.walletId);

    const [leagueRows, walletRows, allActiveMembers] = await Promise.all([
      this.db.select().from(leagues).where(inArray(leagues.id, leagueIds)),
      this.db
        .select({ id: wallets.id, cashBalance: wallets.cashBalance })
        .from(wallets)
        .where(inArray(wallets.id, walletIds)),
      this.db
        .select({ leagueId: leagueMembers.leagueId })
        .from(leagueMembers)
        .where(
          and(
            inArray(leagueMembers.leagueId, leagueIds),
            isNull(leagueMembers.kickedAt)
          )
        ),
    ]);

    // Badges exist only for finalized leagues.
    const finalizedLeagueIds = leagueRows
      .filter((l) => l.finalizedAt !== null)
      .map((l) => l.id);
    const badgeRows =
      finalizedLeagueIds.length > 0
        ? await this.db
            .select({ leagueId: userBadges.leagueId, rank: userBadges.rank })
            .from(userBadges)
            .where(
              and(
                eq(userBadges.userId, normalizedUserId),
                inArray(userBadges.leagueId, finalizedLeagueIds)
              )
            )
        : [];
    const badgeRankByLeague = new Map(
      badgeRows.map((row) => [row.leagueId, row.rank])
    );

    const leagueById = new Map(leagueRows.map((l) => [l.id, l]));
    const walletCashById = new Map(
      walletRows.map((w) => [w.id, Number(w.cashBalance)])
    );
    const countByLeague = new Map<string, number>();
    for (const row of allActiveMembers) {
      countByLeague.set(row.leagueId, (countByLeague.get(row.leagueId) ?? 0) + 1);
    }
    const nicknames = await this.fetchNicknamesByUserId(
      this.db,
      leagueRows.map((l) => l.ownerId)
    );

    const out: LeagueSummary[] = [];
    for (const member of myMembers) {
      const league = leagueById.get(member.leagueId);
      if (!league) continue;
      out.push(
        dbLeagueToSummary({
          row: league,
          memberCount: countByLeague.get(league.id) ?? 0,
          nowMs,
          ownerNickname: nicknames.get(league.ownerId),
          includeInviteCode: true,
          memberExtras: {
            walletId: member.walletId,
            walletCashBalance:
              walletCashById.get(member.walletId) ?? Number(league.startingBalance),
            firstFillAt: member.firstFillAt,
            isOwner: league.ownerId === normalizedUserId,
            finalRank: member.finalRank ?? null,
            finalTotalValue: nullableNumber(member.finalTotalValue),
            finalReturnPct: nullableNumber(member.finalReturnPct),
            badgeRank: badgeRankByLeague.get(league.id) ?? null,
          },
        })
      );
    }
    return out;
  }

  async getLeagueDetail(
    leagueId: string,
    viewerUserId: string | null,
    nowMs: number = Date.now(),
    valuator?: LeagueWalletValuator
  ): Promise<GetLeagueDetailResult> {
    const cleanId = leagueId.trim();
    const selectLeague = async () =>
      (
        await this.db
          .select()
          .from(leagues)
          .where(eq(leagues.id, cleanId))
          .limit(1)
      )[0];
    let league = await selectLeague();
    if (!league) {
      return { ok: false, code: "NOT_FOUND", message: "리그를 찾을 수 없습니다." };
    }

    let activeMembers = await this.selectActiveMembers(this.db, league.id);

    const normalizedViewer = viewerUserId
      ? normalizeLedgerUserId(viewerUserId)
      : null;
    const isActiveMember =
      normalizedViewer !== null &&
      activeMembers.some((m) => m.userId === normalizedViewer);

    // Access first: a private league must not be finalized by an outsider's read.
    if (league.visibility === "private") {
      if (!normalizedViewer) {
        return {
          ok: false,
          code: "AUTH_REQUIRED",
          message: "비공개 리그를 조회하려면 로그인이 필요합니다.",
        };
      }
      if (!isActiveMember) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "비공개 리그는 참여 중인 멤버만 조회할 수 있습니다.",
        };
      }
    }

    const effectiveValuator = valuator ?? getDefaultLeagueValuationService();
    if (league.finalizedAt === null && nowMs >= league.endsAt.getTime()) {
      const { id } = league;
      await finalizeUnlessPending(() => this.finalizeLeague(id, effectiveValuator, nowMs));
      league = await selectLeague();
      if (!league) {
        return { ok: false, code: "NOT_FOUND", message: "리그를 찾을 수 없습니다." };
      }
      activeMembers = await this.selectActiveMembers(this.db, league.id);
    }

    const detail = await this.buildLeagueDetail(
      this.db,
      league,
      activeMembers,
      normalizedViewer,
      nowMs,
      league.finalizedAt !== null ? "stored" : { valuator: effectiveValuator }
    );
    return { ok: true, league: detail };
  }

  async finalizeLeague(
    leagueId: string,
    valuator: LeagueWalletValuator,
    nowMs: number = Date.now()
  ): Promise<FinalizeLeagueResult> {
    const cleanId = leagueId.trim();
    for (let attempt = 1; attempt <= MAX_FINALIZATION_ATTEMPTS; attempt += 1) {
      const league = (await this.db.select().from(leagues).where(eq(leagues.id, cleanId)))[0];
      if (!league) return { status: "not_found", leagueId: cleanId };
      if (league.finalizedAt !== null) {
        return { status: "already_finalized", leagueId: league.id };
      }
      const endsAtMs = league.endsAt.getTime();
      if (nowMs < endsAtMs) return { status: "not_ended", leagueId: league.id };

      // The valuation reads through the same connection pool, so no transaction may wait for it:
      // as many of them as the pool has connections would block each other for good.
      const members = await this.selectActiveMembers(this.db, league.id);
      const snapshots = await this.readWalletSnapshots(this.db, toWalletIds(members));
      const valuation = await valuator.valueWalletsAt(endsAtMs, {
        wallets: snapshots,
        competitionScope: league.competitionScope,
      });
      const result = await this.storeFinalResults(league.id, snapshots, valuation, nowMs);
      if (result) return result;
    }
    throw new Error(`The wallets of league ${cleanId} changed during every valuation`);
  }

  /** Null when the wallets no longer hold what was valued (`valued`). */
  private async storeFinalResults(
    leagueId: string,
    valued: readonly LeagueWalletSnapshot[],
    valuation: LeagueValuationResult,
    nowMs: number
  ): Promise<FinalizeLeagueResult | null> {
    const nowDate = new Date(nowMs);
    return this.db.transaction(async (tx) => {
      // 1. Lock the league row: serializes cron and lazy-read finalization.
      const league = (
        await tx.select().from(leagues).where(eq(leagues.id, leagueId)).for("update")
      )[0];
      if (!league) return { status: "not_found", leagueId };
      if (league.finalizedAt !== null) return { status: "already_finalized", leagueId };

      // 2. Lock member wallets in `wallets.id` ASC order (same order for every multi-wallet lock).
      const members = await tx
        .select()
        .from(leagueMembers)
        .where(eq(leagueMembers.leagueId, league.id));
      const activeMembers = members.filter((m) => m.kickedAt === null);
      const walletIds = toWalletIds(activeMembers);
      if (walletIds.length > 0) {
        await tx
          .select({ id: wallets.id })
          .from(wallets)
          .where(inArray(wallets.id, walletIds))
          .orderBy(asc(wallets.id))
          .for("update");
      }

      // 3. Rank the locked wallets by the prices at `ends_at`.
      const snapshots = await this.readWalletSnapshots(tx, walletIds);
      if (toHoldingsKey(snapshots) !== toHoldingsKey(valued)) return null;
      const cashByWallet = new Map(snapshots.map((w) => [w.walletId, w.cashBalance]));
      const startingBalance = Number(league.startingBalance);
      const standings = computeLeagueStandings({
        startingBalance,
        members: activeMembers.map((m) => ({
          userId: m.userId,
          nickname: m.userId,
          walletId: m.walletId,
          joinedAt: m.joinedAt.toISOString(),
          firstFillAt: m.firstFillAt ? m.firstFillAt.toISOString() : null,
          kickedAt: null,
          isOwner: m.userId === league.ownerId,
          isSelf: false,
          cashBalance: cashByWallet.get(m.walletId) ?? startingBalance,
          holdingsValue: valuation.holdingsValueByWalletId.get(m.walletId) ?? 0,
        })),
      });

      // 4. Store final results; kicked members keep null finals.
      const entryByUser = new Map(
        [...standings.rankings, ...standings.unrankedMembers].map((e) => [e.userId, e])
      );
      for (const member of members) {
        const entry = member.kickedAt === null ? entryByUser.get(member.userId) : undefined;
        await tx
          .update(leagueMembers)
          .set({
            finalRank: entry?.rank ?? null,
            finalTotalValue: entry ? entry.totalValue : null,
            finalReturnPct: entry ? entry.returnPct : null,
          })
          .where(eq(leagueMembers.id, member.id));
      }

      let badgeCount = 0;
      if (standings.badgeWinners.length > 0) {
        const inserted = await tx
          .insert(userBadges)
          .values(
            standings.badgeWinners.map((w) => ({
              userId: w.userId,
              leagueId: league.id,
              rank: w.rank,
              grantedAt: nowDate,
            }))
          )
          .onConflictDoNothing({ target: [userBadges.userId, userBadges.leagueId] })
          .returning();
        badgeCount = inserted.length;
      }

      await tx
        .update(leagues)
        .set({ finalizedAt: nowDate })
        .where(and(eq(leagues.id, league.id), isNull(leagues.finalizedAt)));

      return {
        status: "finalized",
        leagueId: league.id,
        finalizedAt: nowDate.toISOString(),
        rankedCount: standings.rankings.length,
        badgeCount,
      };
    });
  }

  async finalizeDueLeagues(
    valuator: LeagueWalletValuator,
    nowMs: number = Date.now(),
    refreshMatch?: RefreshPendingMatch
  ): Promise<LeagueFinalizationSummary> {
    const dueRows = await this.db
      .select({ id: leagues.id })
      .from(leagues)
      .where(and(isNull(leagues.finalizedAt), lte(leagues.endsAt, new Date(nowMs))));
    return finalizeEach(
      dueRows.map((r) => r.id),
      nowMs,
      (id) => this.finalizeLeague(id, valuator, nowMs),
      refreshMatch
    );
  }

  async listUserBadges(userId: string): Promise<UserBadgeItem[]> {
    const normalizedUserId = normalizeLedgerUserId(userId);
    const rows = await this.db
      .select({
        id: userBadges.id,
        leagueId: userBadges.leagueId,
        rank: userBadges.rank,
        grantedAt: userBadges.grantedAt,
        leagueName: leagues.name,
        endsAt: leagues.endsAt,
        finalTotalValue: leagueMembers.finalTotalValue,
        finalReturnPct: leagueMembers.finalReturnPct,
      })
      .from(userBadges)
      .innerJoin(leagues, eq(userBadges.leagueId, leagues.id))
      .innerJoin(
        leagueMembers,
        and(
          eq(leagueMembers.leagueId, userBadges.leagueId),
          eq(leagueMembers.userId, userBadges.userId)
        )
      )
      .where(eq(userBadges.userId, normalizedUserId));
    return rows
      .map((row) => ({
        id: row.id,
        leagueId: row.leagueId,
        leagueName: row.leagueName,
        rank: row.rank,
        grantedAt: row.grantedAt.toISOString(),
        endsAt: row.endsAt.toISOString(),
        finalTotalValue: nullableNumber(row.finalTotalValue),
        finalReturnPct: nullableNumber(row.finalReturnPct),
      }))
      .sort(
        (a, b) =>
          Date.parse(b.grantedAt) - Date.parse(a.grantedAt) || b.id - a.id
      );
  }

  async getLeagueInvitePreview(
    inviteCode: string,
    viewerUserId: string | null,
    nowMs: number = Date.now()
  ): Promise<GetLeagueInvitePreviewResult> {
    const normalizedCode = normalizeInviteCode(inviteCode);
    if (!isValidInviteCode(normalizedCode)) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "유효하지 않은 초대 코드입니다.",
      };
    }
    const leagueRows = await this.db
      .select()
      .from(leagues)
      .where(eq(leagues.inviteCode, normalizedCode))
      .limit(1);
    const league = leagueRows[0];
    if (!league) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "유효하지 않은 초대 코드입니다.",
      };
    }

    const allMembers = await this.db
      .select()
      .from(leagueMembers)
      .where(eq(leagueMembers.leagueId, league.id));
    const activeCount = allMembers.filter((m) => m.kickedAt === null).length;

    const preview: LeagueInvitePreview = {
      id: league.id,
      name: league.name,
      inviteCode: league.inviteCode,
      visibility: league.visibility,
      competitionScope: Array.isArray(league.competitionScope)
        ? [...league.competitionScope]
        : [],
      startingBalance: Number(league.startingBalance),
      maxMembers: league.maxMembers,
      memberCount: activeCount,
      startsAt: league.startsAt.toISOString(),
      joinDeadline: league.joinDeadline.toISOString(),
      endsAt: league.endsAt.toISOString(),
      finalizedAt: league.finalizedAt ? league.finalizedAt.toISOString() : null,
      status: deriveLeagueStatus(league, nowMs),
    };

    if (viewerUserId) {
      const normalizedViewer = normalizeLedgerUserId(viewerUserId);
      const viewerRow = allMembers.find((m) => m.userId === normalizedViewer);
      const isMember = Boolean(viewerRow && viewerRow.kickedAt === null);
      const isKicked = Boolean(viewerRow && viewerRow.kickedAt !== null);
      let underUserCap = true;
      if (!isMember && !isKicked) {
        const activeJoined = await this.countActiveJoinedLeagues(
          this.db,
          normalizedViewer,
          new Date(nowMs)
        );
        underUserCap = activeJoined < MAX_JOINED_ACTIVE_LEAGUES;
      }
      const canJoin =
        !isMember &&
        !isKicked &&
        league.finalizedAt === null &&
        nowMs < league.endsAt.getTime() &&
        nowMs < league.joinDeadline.getTime() &&
        activeCount < league.maxMembers &&
        underUserCap;

      preview.isMember = isMember;
      preview.isKicked = isKicked;
      preview.canJoin = canJoin;
      preview.walletId = isMember && viewerRow ? viewerRow.walletId : null;
    }

    return { ok: true, preview };
  }
}

// ---------------------------------------------------------------------------
// 2. Local File / Demo Fallback Repository (`.cache/leagues.json`)
// ---------------------------------------------------------------------------

export class FileLeagueRepository implements LeagueRepository {
  readonly kind = "file" as const;

  private readonly ledgerRepo: FileLedgerRepository;
  private readonly leagueFilePath: string;
  private readonly codeGenerator: () => string;

  constructor(options?: {
    ledgerRepo?: FileLedgerRepository;
    leagueFilePath?: string;
    generateCode?: () => string;
  }) {
    this.ledgerRepo =
      options?.ledgerRepo ?? getGlobalDefaultFileLedgerRepository();
    this.leagueFilePath =
      options?.leagueFilePath ?? this.ledgerRepo.getLeagueFilePath();
    this.codeGenerator = options?.generateCode ?? generateInviteCode;
  }

  getFilePath(): string {
    return this.leagueFilePath;
  }

  private countActiveOwnedInStore(
    leaguesMap: Record<string, FileLeagueRow>,
    normalizedUserId: string,
    nowMs: number
  ): number {
    let count = 0;
    for (const league of Object.values(leaguesMap)) {
      if (
        league.ownerId === normalizedUserId &&
        league.finalizedAt === null &&
        toEpochMs(league.endsAt) > nowMs
      ) {
        count += 1;
      }
    }
    return count;
  }

  private countActiveJoinedInStore(
    leaguesMap: Record<string, FileLeagueRow>,
    members: readonly FileLeagueMemberRow[],
    normalizedUserId: string,
    nowMs: number
  ): number {
    let count = 0;
    for (const member of members) {
      if (member.userId !== normalizedUserId || member.kickedAt !== null) {
        continue;
      }
      const league = leaguesMap[member.leagueId];
      if (
        league &&
        league.finalizedAt === null &&
        toEpochMs(league.endsAt) > nowMs
      ) {
        count += 1;
      }
    }
    return count;
  }

  /** Hold every member's wallet lock, taken one by one in `walletId` ASC order. */
  private async withWalletLocksAscending<T>(
    targets: ReadonlyArray<{ walletId: string; userId: string }>,
    fn: () => Promise<T>
  ): Promise<T> {
    const seenUsers = new Set<string>();
    const ordered = [...targets]
      .sort((a, b) => compareIdAsc(a.walletId, b.walletId))
      .filter((t) => {
        // File wallet locks are per user and not re-entrant.
        if (seenUsers.has(t.userId)) return false;
        seenUsers.add(t.userId);
        return true;
      });
    const run = (idx: number): Promise<T> =>
      idx >= ordered.length
        ? fn()
        : this.ledgerRepo.withWalletLock(ordered[idx].userId, () => run(idx + 1));
    return run(0);
  }

  private async buildFileRankingView(
    store: FileLeagueDiskPayload,
    league: FileLeagueRow,
    sortedMembers: readonly FileLeagueMemberRow[],
    normalizedViewer: string | null,
    mode: LeagueRankingMode,
    nowMs: number
  ): Promise<LeagueRankingView> {
    if (mode === "none") return unvaluedRankingView(nowMs);
    const snapshots = this.ledgerRepo.getWalletSnapshots(
      sortedMembers.map((m) => m.walletId)
    );
    const cashByWallet = new Map(snapshots.map((w) => [w.walletId, w.cashBalance]));
    const base = (m: FileLeagueMemberRow) => ({
      userId: m.userId,
      nickname: this.ledgerRepo.getUserNickname(m.userId) ?? m.userId,
      walletId: m.walletId,
      joinedAt: m.joinedAt,
      firstFillAt: m.firstFillAt,
      isOwner: m.userId === league.ownerId,
      isSelf: normalizedViewer !== null && m.userId === normalizedViewer,
      cashBalance: cashByWallet.get(m.walletId) ?? league.startingBalance,
    });

    if (mode === "stored") {
      const badgeRanks = new Map(
        store.badges
          .filter((b) => b.leagueId === league.id)
          .map((b) => [b.userId, b.rank])
      );
      const standings = buildFinalizedLeagueStandings({
        startingBalance: league.startingBalance,
        members: sortedMembers.map((m) => ({
          ...base(m),
          finalRank: m.finalRank,
          finalTotalValue: m.finalTotalValue,
          finalReturnPct: m.finalReturnPct,
          badgeRank: badgeRanks.get(m.userId) ?? null,
        })),
      });
      return {
        ...standings,
        hasLiveMatch: false,
        isFinalized: true,
        rankingAsOf: new Date(toEpochMs(league.endsAt)).toISOString(),
      };
    }

    const valuation = await mode.valuator.valueWalletsLive(nowMs, {
      wallets: snapshots,
      competitionScope: league.competitionScope,
    });
    const standings = computeLeagueStandings({
      startingBalance: league.startingBalance,
      members: sortedMembers.map((m) => ({
        ...base(m),
        kickedAt: null,
        holdingsValue: valuation.holdingsValueByWalletId.get(m.walletId) ?? 0,
      })),
    });
    return {
      rankings: standings.rankings,
      unrankedMembers: standings.unrankedMembers,
      hasLiveMatch: valuation.hasLiveMatch,
      isFinalized: false,
      rankingAsOf: new Date(nowMs).toISOString(),
    };
  }

  private async buildFileLeagueDetail(
    store: FileLeagueDiskPayload,
    league: FileLeagueRow,
    activeMembers: readonly FileLeagueMemberRow[],
    viewerUserId: string | null,
    nowMs: number,
    rankingMode: LeagueRankingMode = "none"
  ): Promise<LeagueDetail> {
    const normalizedViewer = viewerUserId
      ? normalizeLedgerUserId(viewerUserId)
      : null;
    const viewerMember = normalizedViewer
      ? activeMembers.find((m) => m.userId === normalizedViewer) ?? null
      : null;
    const viewerCash = viewerMember
      ? this.ledgerRepo.getWalletCashBalance(viewerMember.walletId) ??
        league.startingBalance
      : null;

    const sortedMembers = [...activeMembers].sort(
      (a, b) => toEpochMs(a.joinedAt) - toEpochMs(b.joinedAt)
    );
    const members: LeagueMemberItem[] = sortedMembers.map((m) => ({
      userId: m.userId,
      nickname: this.ledgerRepo.getUserNickname(m.userId) ?? m.userId,
      joinedAt: m.joinedAt,
      firstFillAt: m.firstFillAt,
      isOwner: m.userId === league.ownerId,
      isSelf: normalizedViewer !== null && m.userId === normalizedViewer,
      finalRank: m.finalRank,
      finalTotalValue: m.finalTotalValue,
      finalReturnPct: m.finalReturnPct,
    }));

    const rankingView = await this.buildFileRankingView(
      store,
      league,
      sortedMembers,
      normalizedViewer,
      rankingMode,
      nowMs
    );
    const viewerBadgeRank = viewerMember
      ? store.badges.find(
          (b) => b.leagueId === league.id && b.userId === viewerMember.userId
        )?.rank ?? null
      : null;

    const ownerNickname =
      this.ledgerRepo.getUserNickname(league.ownerId) ?? undefined;
    const summary = fileLeagueToSummary({
      row: league,
      memberCount: activeMembers.length,
      nowMs,
      ownerNickname,
      includeInviteCode: true,
      ...(viewerMember && viewerCash !== null
        ? {
            memberExtras: {
              walletId: viewerMember.walletId,
              walletCashBalance: viewerCash,
              firstFillAt: viewerMember.firstFillAt,
              isOwner: viewerMember.userId === league.ownerId,
              finalRank: viewerMember.finalRank,
              finalTotalValue: viewerMember.finalTotalValue,
              finalReturnPct: viewerMember.finalReturnPct,
              badgeRank: viewerBadgeRank,
            },
          }
        : {}),
    });

    return {
      ...summary,
      ...rankingView,
      inviteCode: league.inviteCode,
      isOwner:
        normalizedViewer !== null && league.ownerId === normalizedViewer,
      isMember: viewerMember !== null,
      myWalletId: viewerMember ? viewerMember.walletId : null,
      myWalletCashBalance: viewerCash,
      myFirstFillAt: viewerMember ? viewerMember.firstFillAt : null,
      members,
    };
  }

  async createLeague(input: CreateLeagueInput): Promise<CreateLeagueResult> {
    const nowMs = input.nowMs ?? Date.now();
    const schedule = validateLeagueSchedule({
      startsAtMs: input.startsAt.getTime(),
      endsAtMs: input.endsAt.getTime(),
      joinDeadlineMs: input.joinDeadline.getTime(),
      nowMs,
    });
    if (!schedule.ok) {
      return { ok: false, code: "INVALID_INPUT", message: schedule.message };
    }

    const nowIso = new Date(nowMs).toISOString();
    const normalizedOwnerId = normalizeLedgerUserId(input.ownerId);
    const scope = normalizeScope(input.competitionScope);

    return withFileLeagueLock(this.leagueFilePath, async () => {
      const store = readFileLeagueStore(this.leagueFilePath);

      const ownedCount = this.countActiveOwnedInStore(
        store.leagues,
        normalizedOwnerId,
        nowMs
      );
      if (ownedCount >= MAX_OWNED_ACTIVE_LEAGUES) {
        return {
          ok: false,
          code: "CONFLICT",
          message: `진행 중이거나 모집 중인 리그는 최대 ${MAX_OWNED_ACTIVE_LEAGUES}개까지 생성할 수 있습니다.`,
        };
      }

      const joinedCount = this.countActiveJoinedInStore(
        store.leagues,
        store.members,
        normalizedOwnerId,
        nowMs
      );
      if (joinedCount >= MAX_JOINED_ACTIVE_LEAGUES) {
        return {
          ok: false,
          code: "CONFLICT",
          message: `진행 중이거나 모집 중인 리그는 최대 ${MAX_JOINED_ACTIVE_LEAGUES}개까지 참여할 수 있습니다.`,
        };
      }

      const existingCodes = new Set(
        Object.values(store.leagues).map((l) => l.inviteCode)
      );
      let inviteCode: string | null = null;
      for (let attempt = 0; attempt < MAX_INVITE_CODE_RETRIES; attempt += 1) {
        const candidate = normalizeInviteCode(this.codeGenerator());
        if (!existingCodes.has(candidate)) {
          inviteCode = candidate;
          break;
        }
      }
      if (!inviteCode) {
        return {
          ok: false,
          code: "CONFLICT",
          message: "초대 코드 생성에 실패했습니다. 잠시 후 다시 시도해주세요.",
        };
      }

      const leagueId = generateLeagueId();
      const { walletId } = await this.ledgerRepo.createLeagueWallet({
        userId: input.ownerId,
        nickname: input.ownerNickname,
        email: input.ownerEmail,
        leagueId,
        cashBalance: LEAGUE_STARTING_BALANCE,
        nowIso,
      });

      const league: FileLeagueRow = {
        id: leagueId,
        name: input.name.trim(),
        ownerId: normalizedOwnerId,
        inviteCode,
        visibility: input.visibility,
        competitionScope: scope,
        startingBalance: LEAGUE_STARTING_BALANCE,
        maxMembers: input.maxMembers,
        startsAt: new Date(schedule.startsAtMs).toISOString(),
        joinDeadline: new Date(schedule.joinDeadlineMs).toISOString(),
        endsAt: new Date(schedule.endsAtMs).toISOString(),
        finalizedAt: null,
        createdAt: nowIso,
      };
      const member: FileLeagueMemberRow = {
        id: store.nextMemberId++,
        leagueId,
        userId: normalizedOwnerId,
        walletId,
        joinedAt: nowIso,
        kickedAt: null,
        firstFillAt: null,
        finalRank: null,
        finalTotalValue: null,
        finalReturnPct: null,
      };

      store.leagues[leagueId] = league;
      store.members.push(member);
      writeFileLeagueStore(this.leagueFilePath, store);

      const detail = await this.buildFileLeagueDetail(
        store,
        league,
        [member],
        normalizedOwnerId,
        nowMs
      );
      return { ok: true, league: detail, walletId };
    });
  }

  async joinLeague(input: JoinLeagueInput): Promise<JoinLeagueResult> {
    const cleanLeagueId = input.leagueId?.trim() || undefined;
    const cleanInviteCode = input.inviteCode
      ? normalizeInviteCode(input.inviteCode)
      : undefined;
    if (!cleanLeagueId && !cleanInviteCode) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: "초대 코드 또는 리그 ID가 필요합니다.",
      };
    }
    if (!cleanLeagueId && cleanInviteCode && !isValidInviteCode(cleanInviteCode)) {
      return { ok: false, code: "NOT_FOUND", message: "리그를 찾을 수 없습니다." };
    }

    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const normalizedUserId = normalizeLedgerUserId(input.userId);

    return withFileLeagueLock(this.leagueFilePath, async () => {
      const store = readFileLeagueStore(this.leagueFilePath);
      const league = cleanLeagueId
        ? store.leagues[cleanLeagueId]
        : Object.values(store.leagues).find(
            (l) => l.inviteCode === cleanInviteCode
          );
      if (!league) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "리그를 찾을 수 없습니다.",
        };
      }
      if (
        cleanLeagueId &&
        cleanInviteCode &&
        league.inviteCode !== cleanInviteCode
      ) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "초대 코드가 일치하지 않습니다.",
        };
      }
      if (league.visibility === "private" && !cleanInviteCode) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "비공개 리그는 초대 코드로만 참여할 수 있습니다.",
        };
      }

      if (league.finalizedAt !== null || nowMs >= toEpochMs(league.endsAt)) {
        return {
          ok: false,
          code: "UNPROCESSABLE",
          message: "이미 종료된 리그에는 참여할 수 없습니다.",
        };
      }
      if (nowMs >= toEpochMs(league.joinDeadline)) {
        return {
          ok: false,
          code: "UNPROCESSABLE",
          message: "참여 마감 시각이 지나 참여할 수 없습니다.",
        };
      }

      const existing = store.members.find(
        (m) => m.leagueId === league.id && m.userId === normalizedUserId
      );
      if (existing) {
        if (existing.kickedAt !== null) {
          return {
            ok: false,
            code: "FORBIDDEN",
            message: "강퇴된 리그에는 다시 참여할 수 없습니다.",
          };
        }
        return {
          ok: false,
          code: "CONFLICT",
          message: "이미 참여 중인 리그입니다.",
        };
      }

      const activeMembers = store.members.filter(
        (m) => m.leagueId === league.id && m.kickedAt === null
      );
      if (activeMembers.length >= league.maxMembers) {
        return {
          ok: false,
          code: "CONFLICT",
          message: "리그 정원이 가득 찼습니다.",
        };
      }

      const userActiveJoinedCount = this.countActiveJoinedInStore(
        store.leagues,
        store.members,
        normalizedUserId,
        nowMs
      );
      if (userActiveJoinedCount >= MAX_JOINED_ACTIVE_LEAGUES) {
        return {
          ok: false,
          code: "CONFLICT",
          message: `진행 중이거나 모집 중인 리그는 최대 ${MAX_JOINED_ACTIVE_LEAGUES}개까지 참여할 수 있습니다.`,
        };
      }

      const { walletId } = await this.ledgerRepo.createLeagueWallet({
        userId: input.userId,
        nickname: input.nickname,
        email: input.email,
        leagueId: league.id,
        cashBalance: league.startingBalance,
        nowIso,
      });

      const member: FileLeagueMemberRow = {
        id: store.nextMemberId++,
        leagueId: league.id,
        userId: normalizedUserId,
        walletId,
        joinedAt: nowIso,
        kickedAt: null,
        firstFillAt: null,
        finalRank: null,
        finalTotalValue: null,
        finalReturnPct: null,
      };
      store.members.push(member);
      writeFileLeagueStore(this.leagueFilePath, store);

      const detail = await this.buildFileLeagueDetail(
        store,
        league,
        [...activeMembers, member],
        normalizedUserId,
        nowMs
      );
      return { ok: true, league: detail, walletId };
    });
  }

  async kickMember(input: KickMemberInput): Promise<KickMemberResult> {
    const cleanLeagueId = input.leagueId.trim();
    const normalizedActorId = normalizeLedgerUserId(input.actorId);
    const normalizedTargetId = normalizeLedgerUserId(input.targetUserId);
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    return withFileLeagueLock(this.leagueFilePath, async () => {
      const store = readFileLeagueStore(this.leagueFilePath);
      const league = store.leagues[cleanLeagueId];
      if (!league) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "리그를 찾을 수 없습니다.",
        };
      }
      if (league.ownerId !== normalizedActorId) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "리그 방장만 멤버를 강퇴할 수 있습니다.",
        };
      }
      if (normalizedTargetId === normalizedActorId) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: "방장은 자기 자신을 강퇴할 수 없습니다.",
        };
      }
      if (league.finalizedAt !== null) {
        return {
          ok: false,
          code: "UNPROCESSABLE",
          message: "정산이 완료된 리그에서는 멤버를 강퇴할 수 없습니다.",
        };
      }

      const member = store.members.find(
        (m) => m.leagueId === league.id && m.userId === normalizedTargetId
      );
      if (!member) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "해당 리그의 멤버를 찾을 수 없습니다.",
        };
      }
      if (member.kickedAt !== null) {
        return {
          ok: false,
          code: "CONFLICT",
          message: "이미 강퇴된 멤버입니다.",
        };
      }

      // Serialize against concurrent orders on the kicked member's wallet.
      return this.ledgerRepo.withWalletLock(normalizedTargetId, () => {
        const latestStore = readFileLeagueStore(this.leagueFilePath);
        const target = latestStore.members.find(
          (m) => m.leagueId === league.id && m.userId === normalizedTargetId
        );
        if (!target) {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: "해당 리그의 멤버를 찾을 수 없습니다.",
          } as const;
        }
        if (target.kickedAt !== null) {
          return {
            ok: false,
            code: "CONFLICT",
            message: "이미 강퇴된 멤버입니다.",
          } as const;
        }
        target.kickedAt = nowIso;
        writeFileLeagueStore(this.leagueFilePath, latestStore);
        return {
          ok: true,
          leagueId: league.id,
          kickedUserId: normalizedTargetId,
          walletId: target.walletId,
          kickedAt: nowIso,
        } as const;
      });
    });
  }

  async listPublicLeagues(
    nowMs: number = Date.now(),
    limit?: number
  ): Promise<LeagueSummary[]> {
    const safeLimit = clampPublicLimit(limit);
    const store = readFileLeagueStore(this.leagueFilePath);
    const publicLeagues = Object.values(store.leagues)
      .filter((l) => l.visibility === "public")
      .sort((a, b) => toEpochMs(b.createdAt) - toEpochMs(a.createdAt))
      .slice(0, safeLimit);

    return publicLeagues.map((row) => {
      const memberCount = store.members.filter(
        (m) => m.leagueId === row.id && m.kickedAt === null
      ).length;
      return fileLeagueToSummary({
        row,
        memberCount,
        nowMs,
        ownerNickname: this.ledgerRepo.getUserNickname(row.ownerId) ?? undefined,
        includeInviteCode: true,
      });
    });
  }

  async listMyLeagues(
    userId: string,
    nowMs: number = Date.now()
  ): Promise<LeagueSummary[]> {
    const normalizedUserId = normalizeLedgerUserId(userId);
    const store = readFileLeagueStore(this.leagueFilePath);
    const myMembers = store.members
      .filter((m) => m.userId === normalizedUserId && m.kickedAt === null)
      .sort((a, b) => toEpochMs(b.joinedAt) - toEpochMs(a.joinedAt));

    const out: LeagueSummary[] = [];
    for (const member of myMembers) {
      const league = store.leagues[member.leagueId];
      if (!league) continue;
      const memberCount = store.members.filter(
        (m) => m.leagueId === league.id && m.kickedAt === null
      ).length;
      const walletCashBalance =
        this.ledgerRepo.getWalletCashBalance(member.walletId) ??
        league.startingBalance;
      out.push(
        fileLeagueToSummary({
          row: league,
          memberCount,
          nowMs,
          ownerNickname:
            this.ledgerRepo.getUserNickname(league.ownerId) ?? undefined,
          includeInviteCode: true,
          memberExtras: {
            walletId: member.walletId,
            walletCashBalance,
            firstFillAt: member.firstFillAt,
            isOwner: league.ownerId === normalizedUserId,
            finalRank: member.finalRank,
            finalTotalValue: member.finalTotalValue,
            finalReturnPct: member.finalReturnPct,
            badgeRank:
              store.badges.find(
                (b) => b.leagueId === league.id && b.userId === normalizedUserId
              )?.rank ?? null,
          },
        })
      );
    }
    return out;
  }

  async getLeagueDetail(
    leagueId: string,
    viewerUserId: string | null,
    nowMs: number = Date.now(),
    valuator?: LeagueWalletValuator
  ): Promise<GetLeagueDetailResult> {
    const cleanId = leagueId.trim();
    let store = readFileLeagueStore(this.leagueFilePath);
    let league = store.leagues[cleanId];
    if (!league) {
      return { ok: false, code: "NOT_FOUND", message: "리그를 찾을 수 없습니다." };
    }

    const normalizedViewer = viewerUserId
      ? normalizeLedgerUserId(viewerUserId)
      : null;
    const isActiveMember =
      normalizedViewer !== null &&
      store.members.some(
        (m) =>
          m.leagueId === league!.id &&
          m.kickedAt === null &&
          m.userId === normalizedViewer
      );

    // Access first: a private league must not be finalized by an outsider's read.
    if (league.visibility === "private") {
      if (!normalizedViewer) {
        return {
          ok: false,
          code: "AUTH_REQUIRED",
          message: "비공개 리그를 조회하려면 로그인이 필요합니다.",
        };
      }
      if (!isActiveMember) {
        return {
          ok: false,
          code: "FORBIDDEN",
          message: "비공개 리그는 참여 중인 멤버만 조회할 수 있습니다.",
        };
      }
    }

    const effectiveValuator = valuator ?? getDefaultLeagueValuationService();
    if (league.finalizedAt === null && nowMs >= toEpochMs(league.endsAt)) {
      const { id } = league;
      await finalizeUnlessPending(() => this.finalizeLeague(id, effectiveValuator, nowMs));
      store = readFileLeagueStore(this.leagueFilePath);
      league = store.leagues[cleanId];
      if (!league) {
        return { ok: false, code: "NOT_FOUND", message: "리그를 찾을 수 없습니다." };
      }
    }

    const activeMembers = store.members.filter(
      (m) => m.leagueId === league!.id && m.kickedAt === null
    );
    return {
      ok: true,
      league: await this.buildFileLeagueDetail(
        store,
        league,
        activeMembers,
        normalizedViewer,
        nowMs,
        league.finalizedAt !== null ? "stored" : { valuator: effectiveValuator }
      ),
    };
  }

  async finalizeLeague(
    leagueId: string,
    valuator: LeagueWalletValuator,
    nowMs: number = Date.now()
  ): Promise<FinalizeLeagueResult> {
    const cleanId = leagueId.trim();
    const nowIso = new Date(nowMs).toISOString();
    // Lock order mirrors Postgres: league store, then member wallets by id ASC.
    return withFileLeagueLock(this.leagueFilePath, async () => {
      const store = readFileLeagueStore(this.leagueFilePath);
      const league = store.leagues[cleanId];
      if (!league) return { status: "not_found", leagueId: cleanId };
      if (league.finalizedAt !== null) {
        return { status: "already_finalized", leagueId: league.id };
      }
      const endsAtMs = toEpochMs(league.endsAt);
      if (nowMs < endsAtMs) return { status: "not_ended", leagueId: league.id };

      const lockTargets = store.members
        .filter((m) => m.leagueId === league.id && m.kickedAt === null)
        .map((m) => ({ walletId: m.walletId, userId: m.userId }));

      return this.withWalletLocksAscending(lockTargets, async () => {
        // Re-read under the wallet locks: an order may have set `firstFillAt` meanwhile.
        const latest = readFileLeagueStore(this.leagueFilePath);
        const latestLeague = latest.leagues[league.id];
        if (!latestLeague) return { status: "not_found", leagueId: league.id };
        const members = latest.members.filter((m) => m.leagueId === league.id);
        const activeMembers = members.filter((m) => m.kickedAt === null);
        const snapshots = this.ledgerRepo.getWalletSnapshots(
          activeMembers.map((m) => m.walletId).sort(compareIdAsc)
        );
        const cashByWallet = new Map(
          snapshots.map((w) => [w.walletId, w.cashBalance])
        );
        const valuation = await valuator.valueWalletsAt(endsAtMs, {
          wallets: snapshots,
          competitionScope: latestLeague.competitionScope,
        });
        const standings = computeLeagueStandings({
          startingBalance: latestLeague.startingBalance,
          members: activeMembers.map((m) => ({
            userId: m.userId,
            nickname: m.userId,
            walletId: m.walletId,
            joinedAt: m.joinedAt,
            firstFillAt: m.firstFillAt,
            kickedAt: null,
            isOwner: m.userId === latestLeague.ownerId,
            isSelf: false,
            cashBalance: cashByWallet.get(m.walletId) ?? latestLeague.startingBalance,
            holdingsValue: valuation.holdingsValueByWalletId.get(m.walletId) ?? 0,
          })),
        });

        const entryByUser = new Map(
          [...standings.rankings, ...standings.unrankedMembers].map((e) => [e.userId, e])
        );
        for (const member of members) {
          const entry =
            member.kickedAt === null ? entryByUser.get(member.userId) : undefined;
          member.finalRank = entry?.rank ?? null;
          member.finalTotalValue = entry ? entry.totalValue : null;
          member.finalReturnPct = entry ? entry.returnPct : null;
        }

        let badgeCount = 0;
        let nextBadgeId =
          latest.badges.reduce((max, b) => Math.max(max, b.id), 0) + 1;
        for (const winner of standings.badgeWinners) {
          const exists = latest.badges.some(
            (b) => b.userId === winner.userId && b.leagueId === latestLeague.id
          );
          if (exists) continue;
          latest.badges.push({
            id: nextBadgeId++,
            userId: winner.userId,
            leagueId: latestLeague.id,
            rank: winner.rank,
            grantedAt: nowIso,
          });
          badgeCount += 1;
        }

        latestLeague.finalizedAt = nowIso;
        writeFileLeagueStore(this.leagueFilePath, latest);
        return {
          status: "finalized",
          leagueId: latestLeague.id,
          finalizedAt: nowIso,
          rankedCount: standings.rankings.length,
          badgeCount,
        };
      });
    });
  }

  async finalizeDueLeagues(
    valuator: LeagueWalletValuator,
    nowMs: number = Date.now(),
    refreshMatch?: RefreshPendingMatch
  ): Promise<LeagueFinalizationSummary> {
    const store = readFileLeagueStore(this.leagueFilePath);
    const dueIds = Object.values(store.leagues)
      .filter((l) => l.finalizedAt === null && toEpochMs(l.endsAt) <= nowMs)
      .map((l) => l.id);
    return finalizeEach(
      dueIds,
      nowMs,
      (id) => this.finalizeLeague(id, valuator, nowMs),
      refreshMatch
    );
  }

  async listUserBadges(userId: string): Promise<UserBadgeItem[]> {
    const normalizedUserId = normalizeLedgerUserId(userId);
    const store = readFileLeagueStore(this.leagueFilePath);
    const out: UserBadgeItem[] = [];
    for (const badge of store.badges) {
      if (badge.userId !== normalizedUserId) continue;
      const league = store.leagues[badge.leagueId];
      const member = store.members.find(
        (m) => m.leagueId === badge.leagueId && m.userId === normalizedUserId
      );
      if (!league || !member) continue;
      out.push({
        id: badge.id,
        leagueId: badge.leagueId,
        leagueName: league.name,
        rank: badge.rank,
        grantedAt: badge.grantedAt,
        endsAt: league.endsAt,
        finalTotalValue: member.finalTotalValue,
        finalReturnPct: member.finalReturnPct,
      });
    }
    return out.sort(
      (a, b) => Date.parse(b.grantedAt) - Date.parse(a.grantedAt) || b.id - a.id
    );
  }

  async getLeagueInvitePreview(
    inviteCode: string,
    viewerUserId: string | null,
    nowMs: number = Date.now()
  ): Promise<GetLeagueInvitePreviewResult> {
    const normalizedCode = normalizeInviteCode(inviteCode);
    if (!isValidInviteCode(normalizedCode)) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "유효하지 않은 초대 코드입니다.",
      };
    }
    const store = readFileLeagueStore(this.leagueFilePath);
    const league = Object.values(store.leagues).find(
      (l) => l.inviteCode === normalizedCode
    );
    if (!league) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "유효하지 않은 초대 코드입니다.",
      };
    }

    const allMembers = store.members.filter((m) => m.leagueId === league.id);
    const activeCount = allMembers.filter((m) => m.kickedAt === null).length;

    const preview: LeagueInvitePreview = {
      id: league.id,
      name: league.name,
      inviteCode: league.inviteCode,
      visibility: league.visibility,
      competitionScope: [...league.competitionScope],
      startingBalance: league.startingBalance,
      maxMembers: league.maxMembers,
      memberCount: activeCount,
      startsAt: league.startsAt,
      joinDeadline: league.joinDeadline,
      endsAt: league.endsAt,
      finalizedAt: league.finalizedAt,
      status: deriveLeagueStatus(league, nowMs),
    };

    if (viewerUserId) {
      const normalizedViewer = normalizeLedgerUserId(viewerUserId);
      const viewerRow = allMembers.find((m) => m.userId === normalizedViewer);
      const isMember = Boolean(viewerRow && viewerRow.kickedAt === null);
      const isKicked = Boolean(viewerRow && viewerRow.kickedAt !== null);
      const underUserCap =
        isMember || isKicked
          ? false
          : this.countActiveJoinedInStore(
              store.leagues,
              store.members,
              normalizedViewer,
              nowMs
            ) < MAX_JOINED_ACTIVE_LEAGUES;
      const canJoin =
        !isMember &&
        !isKicked &&
        league.finalizedAt === null &&
        nowMs < toEpochMs(league.endsAt) &&
        nowMs < toEpochMs(league.joinDeadline) &&
        activeCount < league.maxMembers &&
        underUserCap;

      preview.isMember = isMember;
      preview.isKicked = isKicked;
      preview.canJoin = canJoin;
      preview.walletId = isMember && viewerRow ? viewerRow.walletId : null;
    }

    return { ok: true, preview };
  }

  static clearMemoryForTesting(filePath?: string): void {
    clearFileLeagueStoreForTesting(filePath);
  }
}

const GLOBAL_DEFAULT_FILE_LEAGUE_REPO_SYMBOL = Symbol.for(
  "pitchtrade.defaultFileLeagueRepo"
);

export function getGlobalDefaultFileLeagueRepository(): FileLeagueRepository {
  const g = globalThis as Record<symbol, FileLeagueRepository | undefined>;
  if (!g[GLOBAL_DEFAULT_FILE_LEAGUE_REPO_SYMBOL]) {
    g[GLOBAL_DEFAULT_FILE_LEAGUE_REPO_SYMBOL] = new FileLeagueRepository({
      ledgerRepo: getGlobalDefaultFileLedgerRepository(),
    });
  }
  return g[GLOBAL_DEFAULT_FILE_LEAGUE_REPO_SYMBOL]!;
}

/**
 * Factory returning `PostgresLeagueRepository` when `DATABASE_URL` is configured,
 * or the process-wide `FileLeagueRepository` paired with `FileLedgerRepository` when unset.
 */
export function getDefaultLeagueRepository(
  rawUrl: string | undefined = process.env.DATABASE_URL
): LeagueRepository {
  const db = getDb(rawUrl);
  if (!db) {
    return getGlobalDefaultFileLeagueRepository();
  }
  return new PostgresLeagueRepository(db);
}

export function clearDefaultLeagueRepositoryForTesting(): void {
  const repo = getGlobalDefaultFileLeagueRepository();
  FileLeagueRepository.clearMemoryForTesting(repo.getFilePath());
}
