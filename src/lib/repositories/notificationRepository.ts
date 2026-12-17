import { and, count, desc, eq, inArray, isNull } from "drizzle-orm";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import { notificationLogs } from "../../db/schema.ts";
import type { NotificationItem } from "../follow.ts";
import { normalizeLedgerUserId } from "./ledgerRepository.ts";

export interface CreateNotificationInput {
  userId: string;
  fixtureId: string;
  triggerType: string;
  title: string;
  body: string;
  targetUrl?: string;
  sentAtMs: number;
}

export interface CreateNotificationResult {
  /** False when the same `(user, fixture, trigger)` notification already existed. */
  created: boolean;
  notification: NotificationItem | null;
}

export interface NotificationRepository {
  readonly kind: "memory" | "postgres";
  /** Newest first. */
  listByUser(userId: string, limit: number): Promise<NotificationItem[]>;
  countUnread(userId: string): Promise<number>;
  /** Insert unless the `(user, fixture, trigger)` notification exists; duplicates are ignored. */
  createIfNotExists(input: CreateNotificationInput): Promise<CreateNotificationResult>;
  /** Mark the given ids (or every unread one) read. Returns how many changed from unread. */
  markRead(userId: string, ids: readonly number[] | "ALL", nowMs: number): Promise<number>;
}

interface MemoryNotificationRow extends NotificationItem {
  userId: string;
}

function toItem(row: MemoryNotificationRow): NotificationItem {
  return {
    id: row.id,
    fixtureId: row.fixtureId,
    triggerType: row.triggerType,
    title: row.title,
    body: row.body,
    targetUrl: row.targetUrl,
    readAt: row.readAt,
    sentAt: row.sentAt,
  };
}

/**
 * In-memory implementation used when `DATABASE_URL` is unset and in unit tests.
 * Shared through `globalThis` so every route bundle sees the same rows.
 */
export class MemoryNotificationRepository implements NotificationRepository {
  readonly kind = "memory" as const;
  private rows: MemoryNotificationRow[] = [];
  private nextId = 1;

  async listByUser(userId: string, limit: number): Promise<NotificationItem[]> {
    const key = normalizeLedgerUserId(userId);
    return this.rows
      .filter((r) => r.userId === key)
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt) || b.id - a.id)
      .slice(0, limit)
      .map(toItem);
  }

  async countUnread(userId: string): Promise<number> {
    const key = normalizeLedgerUserId(userId);
    return this.rows.filter((r) => r.userId === key && r.readAt === null).length;
  }

  async createIfNotExists(
    input: CreateNotificationInput
  ): Promise<CreateNotificationResult> {
    const key = normalizeLedgerUserId(input.userId);
    const duplicate = this.rows.some(
      (r) =>
        r.userId === key &&
        r.fixtureId === input.fixtureId &&
        r.triggerType === input.triggerType
    );
    if (duplicate) return { created: false, notification: null };
    const row: MemoryNotificationRow = {
      id: this.nextId++,
      userId: key,
      fixtureId: input.fixtureId,
      triggerType: input.triggerType,
      title: input.title,
      body: input.body,
      targetUrl: input.targetUrl ?? "/",
      readAt: null,
      sentAt: new Date(input.sentAtMs).toISOString(),
    };
    this.rows.push(row);
    return { created: true, notification: toItem(row) };
  }

  async markRead(
    userId: string,
    ids: readonly number[] | "ALL",
    nowMs: number
  ): Promise<number> {
    const key = normalizeLedgerUserId(userId);
    const idSet = ids === "ALL" ? null : new Set(ids);
    const readAt = new Date(nowMs).toISOString();
    let changed = 0;
    for (const row of this.rows) {
      if (row.userId !== key || row.readAt !== null) continue;
      if (idSet && !idSet.has(row.id)) continue;
      row.readAt = readAt;
      changed += 1;
    }
    return changed;
  }

  clear(): void {
    this.rows = [];
    this.nextId = 1;
  }
}

export function mapDbNotificationRow(
  row: typeof notificationLogs.$inferSelect
): NotificationItem {
  return {
    id: row.id,
    fixtureId: row.fixtureId,
    triggerType: row.triggerType,
    title: row.title,
    body: row.body,
    targetUrl: row.targetUrl,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    sentAt: row.sentAt.toISOString(),
  };
}

/** Supabase PostgreSQL + Drizzle implementation backed by `notification_logs`. */
export class PostgresNotificationRepository implements NotificationRepository {
  readonly kind = "postgres" as const;
  private readonly db: PitchTradeDb;

  constructor(db: PitchTradeDb) {
    this.db = db;
  }

  async listByUser(userId: string, limit: number): Promise<NotificationItem[]> {
    const rows = await this.db
      .select()
      .from(notificationLogs)
      .where(eq(notificationLogs.userId, normalizeLedgerUserId(userId)))
      .orderBy(desc(notificationLogs.sentAt), desc(notificationLogs.id))
      .limit(limit);
    return rows.map(mapDbNotificationRow);
  }

  async countUnread(userId: string): Promise<number> {
    const rows = await this.db
      .select({ total: count() })
      .from(notificationLogs)
      .where(
        and(
          eq(notificationLogs.userId, normalizeLedgerUserId(userId)),
          isNull(notificationLogs.readAt)
        )
      );
    return rows[0]?.total ?? 0;
  }

  async createIfNotExists(
    input: CreateNotificationInput
  ): Promise<CreateNotificationResult> {
    const rows = await this.db
      .insert(notificationLogs)
      .values({
        userId: normalizeLedgerUserId(input.userId),
        fixtureId: input.fixtureId,
        triggerType: input.triggerType,
        title: input.title,
        body: input.body,
        targetUrl: input.targetUrl ?? "/",
        sentAt: new Date(input.sentAtMs),
      })
      .onConflictDoNothing({
        target: [
          notificationLogs.userId,
          notificationLogs.fixtureId,
          notificationLogs.triggerType,
        ],
      })
      .returning();
    return rows[0]
      ? { created: true, notification: mapDbNotificationRow(rows[0]) }
      : { created: false, notification: null };
  }

  async markRead(
    userId: string,
    ids: readonly number[] | "ALL",
    nowMs: number
  ): Promise<number> {
    if (ids !== "ALL" && ids.length === 0) return 0;
    const unreadOfUser = and(
      eq(notificationLogs.userId, normalizeLedgerUserId(userId)),
      isNull(notificationLogs.readAt)
    );
    const rows = await this.db
      .update(notificationLogs)
      .set({ readAt: new Date(nowMs) })
      .where(
        ids === "ALL"
          ? unreadOfUser
          : and(unreadOfUser, inArray(notificationLogs.id, [...ids]))
      )
      .returning({ id: notificationLogs.id });
    return rows.length;
  }
}

const GLOBAL_MEMORY_NOTIFICATION_SYMBOL = Symbol.for(
  "pitchtrade.defaultMemoryNotificationRepo"
);

export function getGlobalMemoryNotificationRepository(): MemoryNotificationRepository {
  const g = globalThis as Record<symbol, MemoryNotificationRepository | undefined>;
  if (!g[GLOBAL_MEMORY_NOTIFICATION_SYMBOL]) {
    g[GLOBAL_MEMORY_NOTIFICATION_SYMBOL] = new MemoryNotificationRepository();
  }
  return g[GLOBAL_MEMORY_NOTIFICATION_SYMBOL]!;
}

const postgresRepoByDb = new WeakMap<PitchTradeDb, PostgresNotificationRepository>();

/** Postgres repository when `DATABASE_URL` is configured, otherwise the shared memory one. */
export function getDefaultNotificationRepository(
  rawUrl: string | undefined = process.env.DATABASE_URL
): NotificationRepository {
  const db = getDb(rawUrl);
  if (!db) return getGlobalMemoryNotificationRepository();
  const cached = postgresRepoByDb.get(db);
  if (cached) return cached;
  const created = new PostgresNotificationRepository(db);
  postgresRepoByDb.set(db, created);
  return created;
}

export function clearDefaultNotificationRepositoryForTesting(): void {
  getGlobalMemoryNotificationRepository().clear();
}
