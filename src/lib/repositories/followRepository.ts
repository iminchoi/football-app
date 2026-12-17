import { and, asc, eq } from "drizzle-orm";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import { userFollows } from "../../db/schema.ts";
import {
  DEFAULT_NOTIFY_MINUTES_BEFORE,
  followKey,
  isNotifyMinutesBefore,
  type FollowInput,
  type FollowRecord,
  type FollowTargetType,
  type NotifyMinutesBefore,
} from "../follow.ts";
import { normalizeLedgerUserId } from "./ledgerRepository.ts";

export interface FollowTargetRef {
  targetType: FollowTargetType;
  targetId: string;
}

/** A follow together with its owner, as read by the kickoff reminder job. */
export interface DispatchFollowRecord extends FollowRecord {
  userId: string;
}

/**
 * Per-user follow storage. Callers pass normalized target ids (`src/lib/follow.ts`);
 * user ids are normalized here the same way as `users.id`.
 */
export interface FollowRepository {
  readonly kind: "memory" | "postgres";
  /** Follows ordered by creation time, oldest first. */
  listByUser(userId: string): Promise<FollowRecord[]>;
  /** Create the follow, or refresh its name (and lead time when given) if it exists. */
  upsertFollow(userId: string, input: FollowInput, nowMs: number): Promise<FollowRecord>;
  /**
   * Add follows that do not exist yet and keep existing rows untouched (server
   * values win), then return the user's full list. Used to merge a device's local
   * follows after login.
   */
  bulkUpsertFollows(
    userId: string,
    inputs: readonly FollowInput[],
    nowMs: number
  ): Promise<FollowRecord[]>;
  /** Set the lead time on one follow, or on every follow when `target` is omitted. Returns rows changed. */
  updateNotifyMinutes(
    userId: string,
    minutes: NotifyMinutesBefore,
    target?: FollowTargetRef
  ): Promise<number>;
  /** Returns true when a follow was removed. */
  deleteFollow(userId: string, target: FollowTargetRef): Promise<boolean>;
  /** Every follow of every user, for the kickoff reminder fan-out. */
  listAllForDispatch(): Promise<DispatchFollowRecord[]>;
}

function toRecord(input: FollowInput, nowMs: number): FollowRecord {
  return {
    targetType: input.targetType,
    targetId: input.targetId,
    targetName: input.targetName,
    notifyMinutesBefore: input.notifyMinutesBefore ?? DEFAULT_NOTIFY_MINUTES_BEFORE,
    createdAt: new Date(nowMs).toISOString(),
  };
}

/**
 * In-memory implementation used when `DATABASE_URL` is unset and in unit tests.
 * Shared through `globalThis` so every route bundle sees the same rows.
 */
export class MemoryFollowRepository implements FollowRepository {
  readonly kind = "memory" as const;
  private readonly byUser = new Map<string, Map<string, FollowRecord>>();

  private bucket(userId: string): Map<string, FollowRecord> {
    const key = normalizeLedgerUserId(userId);
    let bucket = this.byUser.get(key);
    if (!bucket) {
      bucket = new Map();
      this.byUser.set(key, bucket);
    }
    return bucket;
  }

  async listByUser(userId: string): Promise<FollowRecord[]> {
    const bucket = this.byUser.get(normalizeLedgerUserId(userId));
    if (!bucket) return [];
    return [...bucket.values()]
      .map((f) => ({ ...f }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async upsertFollow(
    userId: string,
    input: FollowInput,
    nowMs: number
  ): Promise<FollowRecord> {
    const bucket = this.bucket(userId);
    const key = followKey(input.targetType, input.targetId);
    const existing = bucket.get(key);
    const next: FollowRecord = existing
      ? {
          ...existing,
          targetName: input.targetName,
          notifyMinutesBefore:
            input.notifyMinutesBefore ?? existing.notifyMinutesBefore,
        }
      : toRecord(input, nowMs);
    bucket.set(key, next);
    return { ...next };
  }

  async bulkUpsertFollows(
    userId: string,
    inputs: readonly FollowInput[],
    nowMs: number
  ): Promise<FollowRecord[]> {
    const bucket = this.bucket(userId);
    for (const input of inputs) {
      const key = followKey(input.targetType, input.targetId);
      if (!bucket.has(key)) bucket.set(key, toRecord(input, nowMs));
    }
    return this.listByUser(userId);
  }

  async updateNotifyMinutes(
    userId: string,
    minutes: NotifyMinutesBefore,
    target?: FollowTargetRef
  ): Promise<number> {
    const bucket = this.byUser.get(normalizeLedgerUserId(userId));
    if (!bucket) return 0;
    let changed = 0;
    for (const [key, follow] of bucket) {
      if (target && key !== followKey(target.targetType, target.targetId)) continue;
      bucket.set(key, { ...follow, notifyMinutesBefore: minutes });
      changed += 1;
    }
    return changed;
  }

  async deleteFollow(userId: string, target: FollowTargetRef): Promise<boolean> {
    const bucket = this.byUser.get(normalizeLedgerUserId(userId));
    if (!bucket) return false;
    return bucket.delete(followKey(target.targetType, target.targetId));
  }

  async listAllForDispatch(): Promise<DispatchFollowRecord[]> {
    const result: DispatchFollowRecord[] = [];
    for (const [userId, bucket] of this.byUser) {
      for (const follow of bucket.values()) result.push({ ...follow, userId });
    }
    return result;
  }

  clear(): void {
    this.byUser.clear();
  }
}

export function mapDbUserFollowRow(
  row: typeof userFollows.$inferSelect
): FollowRecord {
  return {
    targetType: row.targetType,
    targetId: row.targetId,
    targetName: row.targetName,
    notifyMinutesBefore: isNotifyMinutesBefore(row.notifyMinutesBefore)
      ? row.notifyMinutesBefore
      : DEFAULT_NOTIFY_MINUTES_BEFORE,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Supabase PostgreSQL + Drizzle implementation backed by `user_follows`. */
export class PostgresFollowRepository implements FollowRepository {
  readonly kind = "postgres" as const;
  private readonly db: PitchTradeDb;

  constructor(db: PitchTradeDb) {
    this.db = db;
  }

  async listByUser(userId: string): Promise<FollowRecord[]> {
    const rows = await this.db
      .select()
      .from(userFollows)
      .where(eq(userFollows.userId, normalizeLedgerUserId(userId)))
      .orderBy(asc(userFollows.createdAt), asc(userFollows.id));
    return rows.map(mapDbUserFollowRow);
  }

  async upsertFollow(
    userId: string,
    input: FollowInput,
    nowMs: number
  ): Promise<FollowRecord> {
    const rows = await this.db
      .insert(userFollows)
      .values({
        userId: normalizeLedgerUserId(userId),
        targetType: input.targetType,
        targetId: input.targetId,
        targetName: input.targetName,
        notifyMinutesBefore:
          input.notifyMinutesBefore ?? DEFAULT_NOTIFY_MINUTES_BEFORE,
        createdAt: new Date(nowMs),
      })
      .onConflictDoUpdate({
        target: [userFollows.userId, userFollows.targetType, userFollows.targetId],
        set: {
          targetName: input.targetName,
          ...(input.notifyMinutesBefore !== undefined
            ? { notifyMinutesBefore: input.notifyMinutesBefore }
            : {}),
        },
      })
      .returning();
    return rows[0] ? mapDbUserFollowRow(rows[0]) : toRecord(input, nowMs);
  }

  async bulkUpsertFollows(
    userId: string,
    inputs: readonly FollowInput[],
    nowMs: number
  ): Promise<FollowRecord[]> {
    const normalizedUserId = normalizeLedgerUserId(userId);
    if (inputs.length > 0) {
      await this.db
        .insert(userFollows)
        .values(
          inputs.map((input) => ({
            userId: normalizedUserId,
            targetType: input.targetType,
            targetId: input.targetId,
            targetName: input.targetName,
            notifyMinutesBefore:
              input.notifyMinutesBefore ?? DEFAULT_NOTIFY_MINUTES_BEFORE,
            createdAt: new Date(nowMs),
          }))
        )
        .onConflictDoNothing({
          target: [userFollows.userId, userFollows.targetType, userFollows.targetId],
        });
    }
    return this.listByUser(normalizedUserId);
  }

  async updateNotifyMinutes(
    userId: string,
    minutes: NotifyMinutesBefore,
    target?: FollowTargetRef
  ): Promise<number> {
    const userCondition = eq(userFollows.userId, normalizeLedgerUserId(userId));
    const rows = await this.db
      .update(userFollows)
      .set({ notifyMinutesBefore: minutes })
      .where(
        target
          ? and(
              userCondition,
              eq(userFollows.targetType, target.targetType),
              eq(userFollows.targetId, target.targetId)
            )
          : userCondition
      )
      .returning({ id: userFollows.id });
    return rows.length;
  }

  async deleteFollow(userId: string, target: FollowTargetRef): Promise<boolean> {
    const rows = await this.db
      .delete(userFollows)
      .where(
        and(
          eq(userFollows.userId, normalizeLedgerUserId(userId)),
          eq(userFollows.targetType, target.targetType),
          eq(userFollows.targetId, target.targetId)
        )
      )
      .returning({ id: userFollows.id });
    return rows.length > 0;
  }

  async listAllForDispatch(): Promise<DispatchFollowRecord[]> {
    const rows = await this.db
      .select()
      .from(userFollows)
      .orderBy(asc(userFollows.userId), asc(userFollows.id));
    return rows.map((row) => ({ ...mapDbUserFollowRow(row), userId: row.userId }));
  }
}

const GLOBAL_MEMORY_FOLLOW_SYMBOL = Symbol.for(
  "pitchtrade.defaultMemoryFollowRepo"
);

export function getGlobalMemoryFollowRepository(): MemoryFollowRepository {
  const g = globalThis as Record<symbol, MemoryFollowRepository | undefined>;
  if (!g[GLOBAL_MEMORY_FOLLOW_SYMBOL]) {
    g[GLOBAL_MEMORY_FOLLOW_SYMBOL] = new MemoryFollowRepository();
  }
  return g[GLOBAL_MEMORY_FOLLOW_SYMBOL]!;
}

const postgresRepoByDb = new WeakMap<PitchTradeDb, PostgresFollowRepository>();

/** Postgres repository when `DATABASE_URL` is configured, otherwise the shared memory one. */
export function getDefaultFollowRepository(
  rawUrl: string | undefined = process.env.DATABASE_URL
): FollowRepository {
  const db = getDb(rawUrl);
  if (!db) return getGlobalMemoryFollowRepository();
  const cached = postgresRepoByDb.get(db);
  if (cached) return cached;
  const created = new PostgresFollowRepository(db);
  postgresRepoByDb.set(db, created);
  return created;
}

export function clearDefaultFollowRepositoryForTesting(): void {
  getGlobalMemoryFollowRepository().clear();
}
