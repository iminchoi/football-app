import { count, eq, gte } from "drizzle-orm";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import { playerProfiles } from "../../db/schema.ts";
import type { PlayerProfileRecord } from "../playerProfile.ts";

export interface PlayerProfileRepository {
  readonly kind: "memory" | "postgres";
  /** Stored profile (fresh or expired), or `null` when missing or storage fails. */
  getProfile(playerId: string): Promise<PlayerProfileRecord | null>;
  /** Insert or replace a profile; storage failures are swallowed (the next request refetches). */
  saveProfile(record: PlayerProfileRecord): Promise<void>;
  /**
   * Profiles fetched from the provider at or after `sinceMs` (found and not-found).
   * Survives restarts in Postgres; returns 0 when storage fails, so callers combine it
   * with an in-process counter.
   */
  countFetchedSince(sinceMs: number): Promise<number>;
}

/**
 * In-memory implementation used when `DATABASE_URL` is unset and in unit tests.
 * Shared through `globalThis` so every route bundle sees the same rows.
 */
export class MemoryPlayerProfileRepository implements PlayerProfileRepository {
  readonly kind = "memory" as const;
  private readonly records = new Map<string, PlayerProfileRecord>();

  async getProfile(playerId: string): Promise<PlayerProfileRecord | null> {
    const rec = this.records.get(playerId);
    return rec ? { ...rec } : null;
  }

  async saveProfile(record: PlayerProfileRecord): Promise<void> {
    this.records.set(record.playerId, { ...record });
  }

  async countFetchedSince(sinceMs: number): Promise<number> {
    let total = 0;
    for (const rec of this.records.values()) {
      if (rec.fetchedAt >= sinceMs) total += 1;
    }
    return total;
  }

  clear(): void {
    this.records.clear();
  }
}

export function mapDbPlayerProfileRow(
  row: typeof playerProfiles.$inferSelect
): PlayerProfileRecord {
  return {
    playerId: row.playerId,
    externalPlayerId: row.externalPlayerId,
    heightCm: row.heightCm,
    birthDate: row.birthDate,
    nationality: row.nationality,
    notFound: row.notFound,
    fetchedAt: row.fetchedAt.getTime(),
    expiresAt: row.expiresAt.getTime(),
  };
}

/** Supabase PostgreSQL + Drizzle implementation backed by `player_profiles`. */
export class PostgresPlayerProfileRepository implements PlayerProfileRepository {
  readonly kind = "postgres" as const;
  private readonly db: PitchTradeDb;

  constructor(db: PitchTradeDb) {
    this.db = db;
  }

  async getProfile(playerId: string): Promise<PlayerProfileRecord | null> {
    try {
      const rows = await this.db
        .select()
        .from(playerProfiles)
        .where(eq(playerProfiles.playerId, playerId))
        .limit(1);
      return rows[0] ? mapDbPlayerProfileRow(rows[0]) : null;
    } catch {
      return null;
    }
  }

  async saveProfile(record: PlayerProfileRecord): Promise<void> {
    const values = {
      externalPlayerId: record.externalPlayerId,
      heightCm: record.heightCm,
      birthDate: record.birthDate,
      nationality: record.nationality,
      notFound: record.notFound,
      fetchedAt: new Date(record.fetchedAt),
      expiresAt: new Date(record.expiresAt),
      updatedAt: new Date(),
    };
    try {
      await this.db
        .insert(playerProfiles)
        .values({ playerId: record.playerId, ...values })
        .onConflictDoUpdate({ target: playerProfiles.playerId, set: values });
    } catch {
      // Fail soft: the profile is refetched on a later request.
    }
  }

  async countFetchedSince(sinceMs: number): Promise<number> {
    try {
      const rows = await this.db
        .select({ total: count() })
        .from(playerProfiles)
        .where(gte(playerProfiles.fetchedAt, new Date(sinceMs)));
      return rows[0]?.total ?? 0;
    } catch {
      return 0;
    }
  }
}

const GLOBAL_MEMORY_PROFILE_SYMBOL = Symbol.for(
  "pitchtrade.defaultMemoryPlayerProfileRepo"
);

export function getGlobalMemoryPlayerProfileRepository(): MemoryPlayerProfileRepository {
  const g = globalThis as Record<
    symbol,
    MemoryPlayerProfileRepository | undefined
  >;
  if (!g[GLOBAL_MEMORY_PROFILE_SYMBOL]) {
    g[GLOBAL_MEMORY_PROFILE_SYMBOL] = new MemoryPlayerProfileRepository();
  }
  return g[GLOBAL_MEMORY_PROFILE_SYMBOL]!;
}

const postgresRepoByDb = new WeakMap<
  PitchTradeDb,
  PostgresPlayerProfileRepository
>();

/** Postgres repository when `DATABASE_URL` is configured, otherwise the shared memory one. */
export function getDefaultPlayerProfileRepository(
  rawUrl: string | undefined = process.env.DATABASE_URL
): PlayerProfileRepository {
  const db = getDb(rawUrl);
  if (!db) return getGlobalMemoryPlayerProfileRepository();
  const cached = postgresRepoByDb.get(db);
  if (cached) return cached;
  const created = new PostgresPlayerProfileRepository(db);
  postgresRepoByDb.set(db, created);
  return created;
}

export function clearDefaultPlayerProfileRepositoryForTesting(): void {
  getGlobalMemoryPlayerProfileRepository().clear();
}
