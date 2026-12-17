import { and, asc, eq, inArray } from "drizzle-orm";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import { pushSubscriptions } from "../../db/schema.ts";
import { normalizeLedgerUserId } from "./ledgerRepository.ts";

/** Browser `PushSubscription` keys needed to encrypt and deliver a Web Push message. */
export interface PushSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string | null;
}

export interface PushSubscriptionRecord {
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent: string | null;
  /** ISO 8601 timestamp. */
  createdAt: string;
  /** ISO 8601 timestamp. */
  updatedAt: string;
}

/**
 * Web Push subscription storage. `endpoint` is unique across all users: saving an
 * endpoint that belongs to another account moves it to the caller, so a shared
 * browser only receives the reminders of whoever subscribed last.
 */
export interface PushSubscriptionRepository {
  readonly kind: "memory" | "postgres";
  listByUser(userId: string): Promise<PushSubscriptionRecord[]>;
  listByUserIds(userIds: readonly string[]): Promise<PushSubscriptionRecord[]>;
  /** Insert, or re-assign the endpoint to `userId` with the latest keys. */
  upsertSubscription(
    userId: string,
    input: PushSubscriptionInput,
    nowMs: number
  ): Promise<PushSubscriptionRecord>;
  /** Returns true when the user's subscription for this endpoint was removed. */
  deleteByUserAndEndpoint(userId: string, endpoint: string): Promise<boolean>;
  /** Remove expired endpoints (push service answered 404/410). Returns rows removed. */
  deleteByEndpoints(endpoints: readonly string[]): Promise<number>;
}

/**
 * In-memory implementation used when `DATABASE_URL` is unset and in unit tests.
 * Shared through `globalThis` so every route bundle sees the same rows.
 */
export class MemoryPushSubscriptionRepository implements PushSubscriptionRepository {
  readonly kind = "memory" as const;
  private readonly byEndpoint = new Map<string, PushSubscriptionRecord>();

  async listByUser(userId: string): Promise<PushSubscriptionRecord[]> {
    return this.listByUserIds([userId]);
  }

  async listByUserIds(userIds: readonly string[]): Promise<PushSubscriptionRecord[]> {
    const keys = new Set(userIds.map(normalizeLedgerUserId));
    return [...this.byEndpoint.values()]
      .filter((r) => keys.has(r.userId))
      .map((r) => ({ ...r }));
  }

  async upsertSubscription(
    userId: string,
    input: PushSubscriptionInput,
    nowMs: number
  ): Promise<PushSubscriptionRecord> {
    const nowIso = new Date(nowMs).toISOString();
    const existing = this.byEndpoint.get(input.endpoint);
    const next: PushSubscriptionRecord = {
      userId: normalizeLedgerUserId(userId),
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      userAgent: input.userAgent ?? null,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.byEndpoint.set(input.endpoint, next);
    return { ...next };
  }

  async deleteByUserAndEndpoint(userId: string, endpoint: string): Promise<boolean> {
    const existing = this.byEndpoint.get(endpoint);
    if (!existing || existing.userId !== normalizeLedgerUserId(userId)) return false;
    return this.byEndpoint.delete(endpoint);
  }

  async deleteByEndpoints(endpoints: readonly string[]): Promise<number> {
    let removed = 0;
    for (const endpoint of new Set(endpoints)) {
      if (this.byEndpoint.delete(endpoint)) removed += 1;
    }
    return removed;
  }

  clear(): void {
    this.byEndpoint.clear();
  }
}

export function mapDbPushSubscriptionRow(
  row: typeof pushSubscriptions.$inferSelect
): PushSubscriptionRecord {
  return {
    userId: row.userId,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    userAgent: row.userAgent,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Supabase PostgreSQL + Drizzle implementation backed by `push_subscriptions`. */
export class PostgresPushSubscriptionRepository implements PushSubscriptionRepository {
  readonly kind = "postgres" as const;
  private readonly db: PitchTradeDb;

  constructor(db: PitchTradeDb) {
    this.db = db;
  }

  async listByUser(userId: string): Promise<PushSubscriptionRecord[]> {
    return this.listByUserIds([userId]);
  }

  async listByUserIds(userIds: readonly string[]): Promise<PushSubscriptionRecord[]> {
    const keys = [...new Set(userIds.map(normalizeLedgerUserId))];
    if (keys.length === 0) return [];
    const rows = await this.db
      .select()
      .from(pushSubscriptions)
      .where(inArray(pushSubscriptions.userId, keys))
      .orderBy(asc(pushSubscriptions.id));
    return rows.map(mapDbPushSubscriptionRow);
  }

  async upsertSubscription(
    userId: string,
    input: PushSubscriptionInput,
    nowMs: number
  ): Promise<PushSubscriptionRecord> {
    const now = new Date(nowMs);
    const owner = normalizeLedgerUserId(userId);
    const userAgent = input.userAgent ?? null;
    const rows = await this.db
      .insert(pushSubscriptions)
      .values({
        userId: owner,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        userAgent,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: {
          userId: owner,
          p256dh: input.p256dh,
          auth: input.auth,
          userAgent,
          updatedAt: now,
        },
      })
      .returning();
    const row = rows[0];
    if (row) return mapDbPushSubscriptionRow(row);
    return {
      userId: owner,
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      userAgent,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
  }

  async deleteByUserAndEndpoint(userId: string, endpoint: string): Promise<boolean> {
    const rows = await this.db
      .delete(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.userId, normalizeLedgerUserId(userId)),
          eq(pushSubscriptions.endpoint, endpoint)
        )
      )
      .returning({ id: pushSubscriptions.id });
    return rows.length > 0;
  }

  async deleteByEndpoints(endpoints: readonly string[]): Promise<number> {
    const unique = [...new Set(endpoints)];
    if (unique.length === 0) return 0;
    const rows = await this.db
      .delete(pushSubscriptions)
      .where(inArray(pushSubscriptions.endpoint, unique))
      .returning({ id: pushSubscriptions.id });
    return rows.length;
  }
}

const GLOBAL_MEMORY_PUSH_SUBSCRIPTION_SYMBOL = Symbol.for(
  "pitchtrade.defaultMemoryPushSubscriptionRepo"
);

export function getGlobalMemoryPushSubscriptionRepository(): MemoryPushSubscriptionRepository {
  const g = globalThis as Record<symbol, MemoryPushSubscriptionRepository | undefined>;
  if (!g[GLOBAL_MEMORY_PUSH_SUBSCRIPTION_SYMBOL]) {
    g[GLOBAL_MEMORY_PUSH_SUBSCRIPTION_SYMBOL] = new MemoryPushSubscriptionRepository();
  }
  return g[GLOBAL_MEMORY_PUSH_SUBSCRIPTION_SYMBOL]!;
}

const postgresRepoByDb = new WeakMap<PitchTradeDb, PostgresPushSubscriptionRepository>();

/** Postgres repository when `DATABASE_URL` is configured, otherwise the shared memory one. */
export function getDefaultPushSubscriptionRepository(
  rawUrl: string | undefined = process.env.DATABASE_URL
): PushSubscriptionRepository {
  const db = getDb(rawUrl);
  if (!db) return getGlobalMemoryPushSubscriptionRepository();
  const cached = postgresRepoByDb.get(db);
  if (cached) return cached;
  const created = new PostgresPushSubscriptionRepository(db);
  postgresRepoByDb.set(db, created);
  return created;
}

export function clearDefaultPushSubscriptionRepositoryForTesting(): void {
  getGlobalMemoryPushSubscriptionRepository().clear();
}
