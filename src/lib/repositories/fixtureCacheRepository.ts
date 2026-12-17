import { desc, eq, inArray, lte } from "drizzle-orm";
import type { Match } from "../../types/index.ts";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import {
  fixturesCache,
  type FixtureCacheKind,
  type FixtureCacheStatus,
} from "../../db/schema.ts";

/**
 * Default cap on cache rows read for league valuation. Production held about
 * 100 rows (9 date lists, 92 fixture details, ~0.7 MB stored) as of 2026-12-18,
 * so this covers several weeks while bounding a single ranking read.
 */
export const DEFAULT_VALUATION_CACHE_ROW_LIMIT = 300;
const MAX_VALUATION_CACHE_ROW_LIMIT = 2_000;

export interface ListCachedMatchesForValuationOptions {
  /** Inclusive upper bound on `match_date` (`YYYY-MM-DD`); rows without a date are skipped. */
  maxDateStr?: string;
  /** Most recent rows to read (by `match_date`, else `fetched_at`). */
  limitRows?: number;
}

export interface ValuationCacheRow {
  kind: FixtureCacheKind;
  fetchedAtMs: number;
  matches: readonly Match[];
}

function clampValuationRowLimit(limitRows: number | undefined): number {
  if (limitRows === undefined || !Number.isFinite(limitRows)) {
    return DEFAULT_VALUATION_CACHE_ROW_LIMIT;
  }
  return Math.max(1, Math.min(MAX_VALUATION_CACHE_ROW_LIMIT, Math.floor(limitRows)));
}

/**
 * Merge cache rows into one match per `match.id`. A `FIXTURE_DETAIL` entry
 * (lineups and events) always wins over a `DATE_LIST` entry, even a newer one,
 * because date lists carry no events and would price every player at base.
 * Within the same kind, the most recently fetched entry wins.
 */
export function mergeCachedMatchesForValuation(
  rows: readonly ValuationCacheRow[]
): Match[] {
  const detailById = new Map<string, { match: Match; fetchedAtMs: number }>();
  const listById = new Map<string, { match: Match; fetchedAtMs: number }>();
  for (const row of rows) {
    const target = row.kind === "FIXTURE_DETAIL" ? detailById : listById;
    for (const match of row.matches) {
      if (!match?.id) continue;
      const existing = target.get(match.id);
      if (!existing || row.fetchedAtMs > existing.fetchedAtMs) {
        target.set(match.id, { match, fetchedAtMs: row.fetchedAtMs });
      }
    }
  }
  const out: Match[] = [];
  for (const { match } of detailById.values()) out.push(match);
  for (const [id, { match }] of listById) {
    if (!detailById.has(id)) out.push(match);
  }
  return out;
}

export interface CachedMatchesByDateRecord {
  date: string;
  matches: Match[];
  status: FixtureCacheStatus;
  fetchedAtMs: number;
  /** `null` indicates permanent retention (e.g., all fixtures on date are FT). */
  expiresAtMs: number | null;
}

export interface CachedFixtureDetailRecord {
  fixtureId: number;
  match: Match;
  status: FixtureCacheStatus;
  fetchedAtMs: number;
  /** `null` indicates permanent retention (finished FT match with full detail). */
  expiresAtMs: number | null;
}

export interface FixtureCacheRepository {
  readonly kind: "memory" | "postgres";
  getMatchesByDate(
    date: string,
    nowMs?: number
  ): Promise<CachedMatchesByDateRecord | null>;
  getStaleMatchesByDate(date: string): Promise<CachedMatchesByDateRecord | null>;
  setMatchesByDate(input: {
    date: string;
    matches: Match[];
    status: FixtureCacheStatus;
    fetchedAtMs: number;
    ttlMs: number | null;
  }): Promise<void>;
  getFixtureDetail(
    fixtureId: number,
    nowMs?: number
  ): Promise<CachedFixtureDetailRecord | null>;
  getFixtureDetails?(
    fixtureIds: readonly number[],
    nowMs?: number
  ): Promise<Map<number, CachedFixtureDetailRecord>>;
  getStaleFixtureDetail(
    fixtureId: number
  ): Promise<CachedFixtureDetailRecord | null>;
  setFixtureDetail(input: {
    fixtureId: number;
    match: Match;
    status: FixtureCacheStatus;
    fetchedAtMs: number;
    ttlMs: number | null;
  }): Promise<void>;
  patchFixtureInCachedDates(match: Match): Promise<void>;
  listRecentCachedMatches?(limit?: number): Promise<Match[]>;
  /**
   * Cached matches for league valuation, merged per match id with fixture
   * details ahead of date lists (`mergeCachedMatchesForValuation`). Reads the
   * cache only; never calls the upstream API.
   */
  listCachedMatchesForValuation?(
    options?: ListCachedMatchesForValuationOptions
  ): Promise<Match[]>;
  clear?(): void;
}

export function dateCacheKey(date: string): string {
  return `date:${date.trim()}`;
}

export function fixtureDetailCacheKey(fixtureId: number): string {
  return `fixture:${fixtureId}`;
}

export function deriveDateMatchesStatus(
  matches: readonly Match[]
): FixtureCacheStatus {
  if (matches.length === 0) return "PRE";
  if (matches.some((m) => m.status === "LIVE")) return "LIVE";
  if (matches.every((m) => m.status === "FT")) return "FT";
  return "PRE";
}

export function deriveSingleFixtureStatus(match: Match): FixtureCacheStatus {
  if (match.status === "FT") return "FT";
  if (match.status === "LIVE") return "LIVE";
  return "PRE";
}

function isRecordFresh(
  expiresAtMs: number | null,
  nowMs: number
): boolean {
  if (expiresAtMs === null) return true; // Permanent FT retention
  return nowMs < expiresAtMs;
}

/**
 * In-memory implementation used automatically when `DATABASE_URL` is unset
 * and in offline unit tests.
 */
export class MemoryFixtureCacheRepository implements FixtureCacheRepository {
  readonly kind = "memory" as const;

  private readonly byDate = new Map<string, CachedMatchesByDateRecord>();
  private readonly byFixture = new Map<number, CachedFixtureDetailRecord>();

  async getMatchesByDate(
    date: string,
    nowMs = Date.now()
  ): Promise<CachedMatchesByDateRecord | null> {
    const rec = this.byDate.get(date.trim());
    if (!rec) return null;
    return isRecordFresh(rec.expiresAtMs, nowMs) ? rec : null;
  }

  async getStaleMatchesByDate(
    date: string
  ): Promise<CachedMatchesByDateRecord | null> {
    return this.byDate.get(date.trim()) ?? null;
  }

  async setMatchesByDate(input: {
    date: string;
    matches: Match[];
    status: FixtureCacheStatus;
    fetchedAtMs: number;
    ttlMs: number | null;
  }): Promise<void> {
    const expiresAtMs =
      input.ttlMs === null ? null : input.fetchedAtMs + input.ttlMs;
    this.byDate.set(input.date.trim(), {
      date: input.date.trim(),
      matches: input.matches,
      status: input.status,
      fetchedAtMs: input.fetchedAtMs,
      expiresAtMs,
    });
  }

  async getFixtureDetail(
    fixtureId: number,
    nowMs = Date.now()
  ): Promise<CachedFixtureDetailRecord | null> {
    const rec = this.byFixture.get(fixtureId);
    if (!rec) return null;
    return isRecordFresh(rec.expiresAtMs, nowMs) ? rec : null;
  }

  async getFixtureDetails(
    fixtureIds: readonly number[],
    nowMs = Date.now()
  ): Promise<Map<number, CachedFixtureDetailRecord>> {
    const out = new Map<number, CachedFixtureDetailRecord>();
    for (const fixtureId of fixtureIds) {
      const rec = this.byFixture.get(fixtureId);
      if (rec && isRecordFresh(rec.expiresAtMs, nowMs)) {
        out.set(fixtureId, rec);
      }
    }
    return out;
  }

  async getStaleFixtureDetail(
    fixtureId: number
  ): Promise<CachedFixtureDetailRecord | null> {
    return this.byFixture.get(fixtureId) ?? null;
  }

  async setFixtureDetail(input: {
    fixtureId: number;
    match: Match;
    status: FixtureCacheStatus;
    fetchedAtMs: number;
    ttlMs: number | null;
  }): Promise<void> {
    const expiresAtMs =
      input.ttlMs === null ? null : input.fetchedAtMs + input.ttlMs;
    this.byFixture.set(input.fixtureId, {
      fixtureId: input.fixtureId,
      match: input.match,
      status: input.status,
      fetchedAtMs: input.fetchedAtMs,
      expiresAtMs,
    });
  }

  async patchFixtureInCachedDates(match: Match): Promise<void> {
    for (const [dateKey, rec] of this.byDate.entries()) {
      const idx = rec.matches.findIndex((m) => m.id === match.id);
      if (idx === -1) continue;
      const nextMatches = [...rec.matches];
      nextMatches[idx] = match;
      const nextStatus = deriveDateMatchesStatus(nextMatches);
      this.byDate.set(dateKey, {
        ...rec,
        matches: nextMatches,
        status: nextStatus,
        expiresAtMs: nextStatus === "FT" ? null : rec.expiresAtMs,
      });
    }
  }

  async listRecentCachedMatches(limit = 100): Promise<Match[]> {
    const out: Match[] = [];
    const seen = new Set<string>();
    const detailRecs = Array.from(this.byFixture.values()).sort(
      (a, b) => b.fetchedAtMs - a.fetchedAtMs
    );
    for (const rec of detailRecs) {
      if (seen.has(rec.match.id)) continue;
      seen.add(rec.match.id);
      out.push(rec.match);
      if (out.length >= limit) return out;
    }
    const dateRecs = Array.from(this.byDate.values()).sort(
      (a, b) => b.fetchedAtMs - a.fetchedAtMs
    );
    for (const rec of dateRecs) {
      for (const m of rec.matches) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(m);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  async listCachedMatchesForValuation(
    options: ListCachedMatchesForValuationOptions = {}
  ): Promise<Match[]> {
    const limitRows = clampValuationRowLimit(options.limitRows);
    const maxDateStr = options.maxDateStr?.trim();
    const rows: Array<ValuationCacheRow & { matchDate: string | null }> = [
      ...Array.from(this.byDate.values()).map((rec) => ({
        kind: "DATE_LIST" as const,
        matchDate: rec.date,
        fetchedAtMs: rec.fetchedAtMs,
        matches: rec.matches,
      })),
      ...Array.from(this.byFixture.values()).map((rec) => ({
        kind: "FIXTURE_DETAIL" as const,
        matchDate: rec.match.utcDate?.slice(0, 10) ?? null,
        fetchedAtMs: rec.fetchedAtMs,
        matches: [rec.match],
      })),
    ];
    const selected = maxDateStr
      ? rows
          .filter(
            (row): row is typeof row & { matchDate: string } =>
              row.matchDate !== null && row.matchDate <= maxDateStr
          )
          .sort((a, b) => b.matchDate.localeCompare(a.matchDate))
      : rows.sort((a, b) => b.fetchedAtMs - a.fetchedAtMs);
    return mergeCachedMatchesForValuation(selected.slice(0, limitRows));
  }

  clear(): void {
    this.byDate.clear();
    this.byFixture.clear();
  }
}

/**
 * Supabase PostgreSQL + Drizzle ORM implementation backed by `fixtures_cache`.
 * Every read/write is guarded so transient DB errors never crash API routes
 * (returning `null` / no-op so memory cache or upstream fallback still works).
 */
export class PostgresFixtureCacheRepository implements FixtureCacheRepository {
  readonly kind = "postgres" as const;
  private readonly db: PitchTradeDb;

  constructor(db: PitchTradeDb) {
    this.db = db;
  }

  async getMatchesByDate(
    date: string,
    nowMs = Date.now()
  ): Promise<CachedMatchesByDateRecord | null> {
    const rec = await this.getStaleMatchesByDate(date);
    if (!rec) return null;
    return isRecordFresh(rec.expiresAtMs, nowMs) ? rec : null;
  }

  async getStaleMatchesByDate(
    date: string
  ): Promise<CachedMatchesByDateRecord | null> {
    try {
      const key = dateCacheKey(date);
      const rows = await this.db
        .select()
        .from(fixturesCache)
        .where(eq(fixturesCache.cacheKey, key))
        .limit(1);
      const row = rows[0];
      if (!row || !Array.isArray(row.payload)) return null;
      return {
        date: row.matchDate ?? date.trim(),
        matches: row.payload as Match[],
        status: row.status,
        fetchedAtMs: row.fetchedAt.getTime(),
        expiresAtMs: row.expiresAt ? row.expiresAt.getTime() : null,
      };
    } catch {
      return null;
    }
  }

  async setMatchesByDate(input: {
    date: string;
    matches: Match[];
    status: FixtureCacheStatus;
    fetchedAtMs: number;
    ttlMs: number | null;
  }): Promise<void> {
    try {
      const cleanDate = input.date.trim();
      const key = dateCacheKey(cleanDate);
      const fetchedAt = new Date(input.fetchedAtMs);
      const expiresAt =
        input.ttlMs === null ? null : new Date(input.fetchedAtMs + input.ttlMs);

      await this.db
        .insert(fixturesCache)
        .values({
          cacheKey: key,
          kind: "DATE_LIST",
          matchDate: cleanDate,
          fixtureId: null,
          status: input.status,
          payload: input.matches,
          fetchedAt,
          expiresAt,
        })
        .onConflictDoUpdate({
          target: fixturesCache.cacheKey,
          set: {
            status: input.status,
            payload: input.matches,
            fetchedAt,
            expiresAt,
          },
        });
    } catch {
      // Non-fatal: caller retains in-memory cache snapshot
    }
  }

  async getFixtureDetail(
    fixtureId: number,
    nowMs = Date.now()
  ): Promise<CachedFixtureDetailRecord | null> {
    const rec = await this.getStaleFixtureDetail(fixtureId);
    if (!rec) return null;
    return isRecordFresh(rec.expiresAtMs, nowMs) ? rec : null;
  }

  async getFixtureDetails(
    fixtureIds: readonly number[],
    nowMs = Date.now()
  ): Promise<Map<number, CachedFixtureDetailRecord>> {
    const out = new Map<number, CachedFixtureDetailRecord>();
    if (fixtureIds.length === 0) return out;
    try {
      const uniqueIds = Array.from(new Set(fixtureIds));
      const keys = uniqueIds.map((id) => fixtureDetailCacheKey(id));
      const rows = await this.db
        .select()
        .from(fixturesCache)
        .where(inArray(fixturesCache.cacheKey, keys));
      for (const row of rows) {
        if (!row || Array.isArray(row.payload)) continue;
        const fId =
          row.fixtureId ??
          Number(row.cacheKey.replace(/^fixture:/, ""));
        if (!Number.isFinite(fId)) continue;
        const expiresAtMs = row.expiresAt ? row.expiresAt.getTime() : null;
        if (!isRecordFresh(expiresAtMs, nowMs)) continue;
        out.set(fId, {
          fixtureId: fId,
          match: row.payload as Match,
          status: row.status,
          fetchedAtMs: row.fetchedAt.getTime(),
          expiresAtMs,
        });
      }
    } catch {
      // Non-fatal: caller falls back to upstream fetch
    }
    return out;
  }

  async getStaleFixtureDetail(
    fixtureId: number
  ): Promise<CachedFixtureDetailRecord | null> {
    try {
      const key = fixtureDetailCacheKey(fixtureId);
      const rows = await this.db
        .select()
        .from(fixturesCache)
        .where(eq(fixturesCache.cacheKey, key))
        .limit(1);
      const row = rows[0];
      if (!row || Array.isArray(row.payload)) return null;
      return {
        fixtureId: row.fixtureId ?? fixtureId,
        match: row.payload as Match,
        status: row.status,
        fetchedAtMs: row.fetchedAt.getTime(),
        expiresAtMs: row.expiresAt ? row.expiresAt.getTime() : null,
      };
    } catch {
      return null;
    }
  }

  async setFixtureDetail(input: {
    fixtureId: number;
    match: Match;
    status: FixtureCacheStatus;
    fetchedAtMs: number;
    ttlMs: number | null;
  }): Promise<void> {
    try {
      const key = fixtureDetailCacheKey(input.fixtureId);
      const fetchedAt = new Date(input.fetchedAtMs);
      const expiresAt =
        input.ttlMs === null ? null : new Date(input.fetchedAtMs + input.ttlMs);
      const matchDate = input.match.utcDate?.slice(0, 10) ?? null;

      await this.db
        .insert(fixturesCache)
        .values({
          cacheKey: key,
          kind: "FIXTURE_DETAIL",
          matchDate,
          fixtureId: input.fixtureId,
          status: input.status,
          payload: input.match,
          fetchedAt,
          expiresAt,
        })
        .onConflictDoUpdate({
          target: fixturesCache.cacheKey,
          set: {
            matchDate,
            status: input.status,
            payload: input.match,
            fetchedAt,
            expiresAt,
          },
        });
    } catch {
      // Non-fatal: caller retains in-memory cache snapshot
    }
  }

  async patchFixtureInCachedDates(match: Match): Promise<void> {
    try {
      const dateStr = match.utcDate?.slice(0, 10);
      if (!dateStr) return;
      const existing = await this.getStaleMatchesByDate(dateStr);
      if (!existing) return;
      const idx = existing.matches.findIndex((m) => m.id === match.id);
      if (idx === -1) return;
      const nextMatches = [...existing.matches];
      nextMatches[idx] = match;
      const nextStatus = deriveDateMatchesStatus(nextMatches);
      const ttlMs =
        nextStatus === "FT" || existing.expiresAtMs === null
          ? null
          : Math.max(0, existing.expiresAtMs - existing.fetchedAtMs);
      await this.setMatchesByDate({
        date: dateStr,
        matches: nextMatches,
        status: nextStatus,
        fetchedAtMs: existing.fetchedAtMs,
        ttlMs,
      });
    } catch {
      // Non-fatal
    }
  }
  async listRecentCachedMatches(limit = 100): Promise<Match[]> {
    try {
      const rows = await this.db
        .select()
        .from(fixturesCache)
        .orderBy(desc(fixturesCache.fetchedAt))
        .limit(50);
      const out: Match[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        if (!row || !row.payload) continue;
        if (Array.isArray(row.payload)) {
          for (const item of row.payload as Match[]) {
            if (!item?.id || seen.has(item.id)) continue;
            seen.add(item.id);
            out.push(item);
            if (out.length >= limit) return out;
          }
        } else {
          const item = row.payload as Match;
          if (!item?.id || seen.has(item.id)) continue;
          seen.add(item.id);
          out.push(item);
          if (out.length >= limit) return out;
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async listCachedMatchesForValuation(
    options: ListCachedMatchesForValuationOptions = {}
  ): Promise<Match[]> {
    const limitRows = clampValuationRowLimit(options.limitRows);
    const maxDateStr = options.maxDateStr?.trim();
    try {
      // `match_date <= max` also drops NULL dates, so DESC ordering never sees them.
      const rows = maxDateStr
        ? await this.db
            .select()
            .from(fixturesCache)
            .where(lte(fixturesCache.matchDate, maxDateStr))
            .orderBy(desc(fixturesCache.matchDate))
            .limit(limitRows)
        : await this.db
            .select()
            .from(fixturesCache)
            .orderBy(desc(fixturesCache.fetchedAt))
            .limit(limitRows);
      return mergeCachedMatchesForValuation(
        rows
          .filter((row) => row && row.payload)
          .map((row) => ({
            kind: row.kind,
            fetchedAtMs: row.fetchedAt.getTime(),
            matches: Array.isArray(row.payload)
              ? (row.payload as Match[])
              : [row.payload as Match],
          }))
      );
    } catch {
      return [];
    }
  }
}

const GLOBAL_MEMORY_FIXTURE_CACHE_SYMBOL = Symbol.for(
  "pitchtrade.defaultMemoryFixtureCacheRepo"
);

function getGlobalDefaultMemoryRepo(): MemoryFixtureCacheRepository {
  const g = globalThis as Record<
    symbol,
    MemoryFixtureCacheRepository | undefined
  >;
  if (!g[GLOBAL_MEMORY_FIXTURE_CACHE_SYMBOL]) {
    g[GLOBAL_MEMORY_FIXTURE_CACHE_SYMBOL] = new MemoryFixtureCacheRepository();
  }
  return g[GLOBAL_MEMORY_FIXTURE_CACHE_SYMBOL]!;
}

const postgresRepoByDb = new WeakMap<PitchTradeDb, PostgresFixtureCacheRepository>();

/**
 * Factory returning `PostgresFixtureCacheRepository` when `DATABASE_URL` is configured,
 * or safely falling back to a process-shared `globalThis` `MemoryFixtureCacheRepository`.
 */
export function getDefaultFixtureCacheRepository(
  rawUrl: string | undefined = process.env.DATABASE_URL
): FixtureCacheRepository {
  const db = getDb(rawUrl);
  if (!db) {
    return getGlobalDefaultMemoryRepo();
  }
  const cached = postgresRepoByDb.get(db);
  if (cached) return cached;
  const created = new PostgresFixtureCacheRepository(db);
  postgresRepoByDb.set(db, created);
  return created;
}

export function clearDefaultFixtureCacheRepositoryForTesting(): void {
  getGlobalDefaultMemoryRepo().clear();
}
