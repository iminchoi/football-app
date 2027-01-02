import { and, between, desc, eq, inArray, lte, sql } from "drizzle-orm";
import type { Match } from "../../types/index.ts";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import {
  fixturesCache,
  type FixtureCacheKind,
  type FixtureCacheStatus,
} from "../../db/schema.ts";
import { keepMatchFacts } from "../matchSync.ts";
import { getMatchDateRange, isInMatchDateRange } from "../matchDateRange.ts";
import { getDateListTtlMs, getIdleDetailTtlMs } from "../providers/refreshPlan.ts";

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
  /**
   * `null` indicates permanent retention (e.g., all fixtures on date are FT). Any other value is
   * only the latest possible expiry: read `getDateListExpiryMs`.
   */
  expiresAtMs: number | null;
}

export interface CachedFixtureDetailRecord {
  fixtureId: number;
  match: Match;
  status: FixtureCacheStatus;
  fetchedAtMs: number;
  /**
   * `null` indicates permanent retention (finished FT match with full detail). Any other value is
   * only the latest possible expiry: read `getDetailExpiryMs`.
   */
  expiresAtMs: number | null;
}

export interface DateListInput {
  date: string;
  matches: Match[];
  status: FixtureCacheStatus;
  /** When the request for the list was sent. */
  fetchedAtMs: number;
  ttlMs: number | null;
}

/** How long the matches of all stored lists are remembered by id. */
export const LISTED_DATES_TTL_MS = 60_000;

export interface FixtureDetailUpdate {
  fixtureId: number;
  /** When the request for the detail was sent. */
  fetchedAtMs: number;
  ttlMs: number | null;
  /** Must be synchronous and free of side effects outside its result. */
  update: (stored: Match | null) => Match;
}

export interface FixtureCacheRepository {
  readonly kind: "memory" | "postgres";
  getMatchesByDate(
    date: string,
    nowMs?: number
  ): Promise<CachedMatchesByDateRecord | null>;
  getStaleMatchesByDate(date: string): Promise<CachedMatchesByDateRecord | null>;
  /**
   * Stores a date list and returns the one now stored, or null when storage failed. Newer
   * details in the stored list stay; a list older than the stored one only adds its newer details.
   */
  setMatchesByDate(input: DateListInput): Promise<CachedMatchesByDateRecord | null>;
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
  /** The stored ones of `fixtureIds`, of any age, in one read. */
  getStaleFixtureDetails(
    fixtureIds: readonly number[]
  ): Promise<Map<number, CachedFixtureDetailRecord>>;
  /**
   * Replaces the stored detail by `update(stored)` with no other write in between, and
   * returns the detail now stored, or null when storage failed. A detail fetched before
   * the stored one changes nothing; the stored one is returned.
   */
  updateFixtureDetail(input: FixtureDetailUpdate): Promise<Match | null>;
  /** Puts details into the stored lists of their dates, unless a list shows newer data. */
  patchFixturesInCachedDates(matches: readonly Match[]): Promise<void>;
  /**
   * The match `matchId` in a stored list of any age, within `getMatchDateRange` of `nowMs`, or
   * null. A list stored by another server instance can be missed for `LISTED_DATES_TTL_MS`.
   */
  findListedMatch(matchId: string, nowMs: number): Promise<Match | null>;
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

const KST_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Date lists are keyed by KST date (API-Football is queried with `timezone=Asia/Seoul`). */
export function kstDateKey(ms: number): string {
  return KST_DATE_FORMATTER.format(new Date(ms));
}

/** Date of the list that holds the match, or null without a valid kickoff. */
function listDateOf(match: Match): string | null {
  const kickoffMs = Date.parse(match.utcDate ?? "");
  return Number.isNaN(kickoffMs) ? null : kstDateKey(kickoffMs);
}

function groupByListDate(matches: readonly Match[]): Map<string, Match[]> {
  const byDate = new Map<string, Match[]>();
  for (const match of matches) {
    const date = listDateOf(match);
    if (date) byDate.set(date, [...(byDate.get(date) ?? []), match]);
  }
  return byDate;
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
 * When the list expires, seen at `nowMs`; null for one kept for good. The lifetime follows the
 * distance of its date at that time, so it changes at midnight for lists already stored.
 */
export function getDateListExpiryMs(
  list: CachedMatchesByDateRecord,
  nowMs: number
): number | null {
  if (list.expiresAtMs === null) return null;
  const ttlMs = getDateListTtlMs(list.date, kstDateKey(nowMs));
  return Math.min(list.expiresAtMs, list.fetchedAtMs + ttlMs);
}

/**
 * When the detail expires, seen at `nowMs`; null for one kept for good. Before the kickoff the
 * lifetime follows the time left, so it gets shorter for details already stored.
 */
export function getDetailExpiryMs(
  detail: Pick<CachedFixtureDetailRecord, "match" | "fetchedAtMs" | "expiresAtMs">,
  nowMs: number
): number | null {
  if (detail.expiresAtMs === null) return null;
  const ttlMs = getIdleDetailTtlMs(detail.match, nowMs);
  return ttlMs === null
    ? detail.expiresAtMs
    : Math.min(detail.expiresAtMs, detail.fetchedAtMs + ttlMs);
}

/** Whether `match` holds a detail fetched after `fetchedAtMs`. */
export function holdsNewerDetail(match: Match, fetchedAtMs: number | undefined): boolean {
  return (match.detailFetchedAtMs ?? -Infinity) > (fetchedAtMs ?? -Infinity);
}

/** The list with other matches. Its expiry stays, but only a finished list is kept for good. */
function withMatches(
  list: CachedMatchesByDateRecord,
  matches: Match[]
): CachedMatchesByDateRecord {
  const status = deriveDateMatchesStatus(matches);
  return {
    ...list,
    matches,
    status,
    expiresAtMs: status === "FT" ? list.expiresAtMs : (list.expiresAtMs ?? list.fetchedAtMs),
  };
}

export function toDateListRecord(input: DateListInput): CachedMatchesByDateRecord {
  return {
    date: input.date.trim(),
    matches: input.matches,
    status: input.status,
    fetchedAtMs: input.fetchedAtMs,
    expiresAtMs: input.ttlMs === null ? null : input.fetchedAtMs + input.ttlMs,
  };
}

/**
 * The newer list with the newer details of the older one; `stored` itself when nothing changes.
 * A match without a detail is as old as its list. A running match that has no facts in the
 * newer one keeps the earlier ones.
 */
export function mergeDateList(
  stored: CachedMatchesByDateRecord | null,
  incoming: CachedMatchesByDateRecord
): CachedMatchesByDateRecord {
  if (!stored) return incoming;
  const [base, other] =
    stored.fetchedAtMs > incoming.fetchedAtMs ? [stored, incoming] : [incoming, stored];
  const others = new Map(other.matches.map((match) => [match.id, match]));
  const matches = base.matches.map((match) => {
    const candidate = others.get(match.id);
    const shownAtMs = match.detailFetchedAtMs ?? base.fetchedAtMs;
    if (!candidate) return match;
    return holdsNewerDetail(candidate, shownAtMs)
      ? keepMatchFacts(candidate, match)
      : keepMatchFacts(match, candidate);
  });
  const isChanged = matches.some((match, index) => match !== base.matches[index]);
  return isChanged ? withMatches(base, matches) : base;
}

/**
 * The list with `details` in it, or null when it lacks them all or shows newer data. A running
 * match keeps its facts when its detail has none.
 */
export function patchDateList(
  list: CachedMatchesByDateRecord,
  details: readonly Match[]
): CachedMatchesByDateRecord | null {
  const byId = new Map(details.map((match) => [match.id, match]));
  const matches = list.matches.map((match) => {
    const detail = byId.get(match.id);
    const shownAtMs = match.detailFetchedAtMs ?? list.fetchedAtMs;
    return detail && shownAtMs <= (detail.detailFetchedAtMs ?? -Infinity)
      ? keepMatchFacts(detail, match)
      : match;
  });
  const isChanged = matches.some((match, index) => match !== list.matches[index]);
  return isChanged ? withMatches(list, matches) : null;
}

function keepFreshDetails(
  details: ReadonlyMap<number, CachedFixtureDetailRecord>,
  nowMs: number
): Map<number, CachedFixtureDetailRecord> {
  return new Map(
    [...details].filter(([, rec]) => isRecordFresh(getDetailExpiryMs(rec, nowMs), nowMs))
  );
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
    return isRecordFresh(getDateListExpiryMs(rec, nowMs), nowMs) ? rec : null;
  }

  async getStaleMatchesByDate(
    date: string
  ): Promise<CachedMatchesByDateRecord | null> {
    return this.byDate.get(date.trim()) ?? null;
  }

  async setMatchesByDate(input: DateListInput): Promise<CachedMatchesByDateRecord | null> {
    const incoming = toDateListRecord(input);
    const list = mergeDateList(this.byDate.get(incoming.date) ?? null, incoming);
    this.byDate.set(incoming.date, list);
    return list;
  }

  async getFixtureDetail(
    fixtureId: number,
    nowMs = Date.now()
  ): Promise<CachedFixtureDetailRecord | null> {
    const rec = this.byFixture.get(fixtureId);
    if (!rec) return null;
    return isRecordFresh(getDetailExpiryMs(rec, nowMs), nowMs) ? rec : null;
  }

  async getFixtureDetails(
    fixtureIds: readonly number[],
    nowMs = Date.now()
  ): Promise<Map<number, CachedFixtureDetailRecord>> {
    return keepFreshDetails(await this.getStaleFixtureDetails(fixtureIds), nowMs);
  }

  async getStaleFixtureDetails(
    fixtureIds: readonly number[]
  ): Promise<Map<number, CachedFixtureDetailRecord>> {
    const out = new Map<number, CachedFixtureDetailRecord>();
    for (const fixtureId of fixtureIds) {
      const rec = this.byFixture.get(fixtureId);
      if (rec) out.set(fixtureId, rec);
    }
    return out;
  }

  async getStaleFixtureDetail(
    fixtureId: number
  ): Promise<CachedFixtureDetailRecord | null> {
    return this.byFixture.get(fixtureId) ?? null;
  }

  async updateFixtureDetail({
    fixtureId,
    fetchedAtMs,
    ttlMs,
    update,
  }: FixtureDetailUpdate): Promise<Match | null> {
    const stored = this.byFixture.get(fixtureId);
    if (stored && stored.fetchedAtMs > fetchedAtMs) return stored.match;
    const match = update(stored?.match ?? null);
    this.byFixture.set(fixtureId, {
      fixtureId,
      match,
      status: deriveSingleFixtureStatus(match),
      fetchedAtMs,
      expiresAtMs: ttlMs === null ? null : fetchedAtMs + ttlMs,
    });
    return match;
  }

  async patchFixturesInCachedDates(matches: readonly Match[]): Promise<void> {
    for (const [date, details] of groupByListDate(matches)) {
      const list = this.byDate.get(date);
      if (list) this.byDate.set(date, patchDateList(list, details) ?? list);
    }
  }

  async findListedMatch(matchId: string, nowMs: number): Promise<Match | null> {
    const today = kstDateKey(nowMs);
    for (const { date, matches } of this.byDate.values()) {
      const match = isInMatchDateRange(date, today) && matches.find(({ id }) => id === matchId);
      if (match) return match;
    }
    return null;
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

type FixtureCacheRow = typeof fixturesCache.$inferSelect;

function toDateRecord(row: FixtureCacheRow | undefined): CachedMatchesByDateRecord | null {
  if (!row || !Array.isArray(row.payload)) return null;
  return {
    date: row.matchDate ?? row.cacheKey.replace(/^date:/, ""),
    matches: row.payload,
    status: row.status,
    fetchedAtMs: row.fetchedAt.getTime(),
    expiresAtMs: row.expiresAt ? row.expiresAt.getTime() : null,
  };
}

function toDetailRecord(row: FixtureCacheRow | undefined): CachedFixtureDetailRecord | null {
  if (!row || Array.isArray(row.payload)) return null;
  const fixtureId = row.fixtureId ?? Number(row.cacheKey.replace(/^fixture:/, ""));
  if (!Number.isFinite(fixtureId)) return null;
  return {
    fixtureId,
    match: row.payload,
    status: row.status,
    fetchedAtMs: row.fetchedAt.getTime(),
    expiresAtMs: row.expiresAt ? row.expiresAt.getTime() : null,
  };
}

const toDateRow = (list: CachedMatchesByDateRecord): FixtureCacheRow => ({
  cacheKey: dateCacheKey(list.date),
  kind: "DATE_LIST",
  matchDate: list.date,
  fixtureId: null,
  status: list.status,
  payload: list.matches,
  fetchedAt: new Date(list.fetchedAtMs),
  expiresAt: list.expiresAtMs === null ? null : new Date(list.expiresAtMs),
});

/**
 * Supabase PostgreSQL + Drizzle ORM implementation backed by `fixtures_cache`.
 * Every read/write is guarded so transient DB errors never crash API routes
 * (returning `null` / no-op so memory cache or upstream fallback still works).
 */
export class PostgresFixtureCacheRepository implements FixtureCacheRepository {
  readonly kind = "postgres" as const;
  private readonly db: PitchTradeDb;
  /**
   * Date of the list of each match, by match id. Anybody can ask for any id, and looking for one
   * in the stored lists reads them all, so the ids are read once for all.
   */
  private listedDates: {
    today: string;
    readAtMs: number;
    work: Promise<ReadonlyMap<string, string>>;
  } | null = null;

  constructor(db: PitchTradeDb) {
    this.db = db;
  }

  /**
   * Replaces the row of `cacheKey` by `change(row)`, unless that is null, and returns the row
   * now stored, or null when storage failed. The advisory lock comes first because
   * `SELECT ... FOR UPDATE` locks nothing while the row does not exist. A stuck writer makes
   * the others fail after 3 seconds instead of blocking every page that shows the fixture.
   */
  private async changeRow(
    cacheKey: string,
    change: (stored: FixtureCacheRow | undefined) => FixtureCacheRow | null
  ): Promise<FixtureCacheRow | null> {
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(
          sql`select set_config('lock_timeout', '3s', true), pg_advisory_xact_lock(hashtextextended(${cacheKey}, 0))`
        );
        const [stored] = await tx
          .select()
          .from(fixturesCache)
          .where(eq(fixturesCache.cacheKey, cacheKey))
          .limit(1);
        const next = change(stored);
        if (!next) return stored ?? null;
        await tx
          .insert(fixturesCache)
          .values(next)
          .onConflictDoUpdate({ target: fixturesCache.cacheKey, set: next });
        return next;
      });
    } catch (err) {
      // The message of a failed query holds the whole payload; its cause does not.
      const cause = err instanceof Error ? (err.cause ?? err) : err;
      console.error(`[fixtures_cache] ${cacheKey} was not stored`, cause);
      return null;
    }
  }

  async getMatchesByDate(
    date: string,
    nowMs = Date.now()
  ): Promise<CachedMatchesByDateRecord | null> {
    const rec = await this.getStaleMatchesByDate(date);
    if (!rec) return null;
    return isRecordFresh(getDateListExpiryMs(rec, nowMs), nowMs) ? rec : null;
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
      return toDateRecord(rows[0]);
    } catch {
      return null;
    }
  }

  async setMatchesByDate(input: DateListInput): Promise<CachedMatchesByDateRecord | null> {
    const row = await this.changeRow(dateCacheKey(input.date), (stored) => {
      const current = toDateRecord(stored);
      const list = mergeDateList(current, toDateListRecord(input));
      return list === current ? null : toDateRow(list);
    });
    this.listedDates = null;
    return toDateRecord(row ?? undefined);
  }

  async getFixtureDetail(
    fixtureId: number,
    nowMs = Date.now()
  ): Promise<CachedFixtureDetailRecord | null> {
    const rec = await this.getStaleFixtureDetail(fixtureId);
    if (!rec) return null;
    return isRecordFresh(getDetailExpiryMs(rec, nowMs), nowMs) ? rec : null;
  }

  async getFixtureDetails(
    fixtureIds: readonly number[],
    nowMs = Date.now()
  ): Promise<Map<number, CachedFixtureDetailRecord>> {
    return keepFreshDetails(await this.getStaleFixtureDetails(fixtureIds), nowMs);
  }

  async getStaleFixtureDetails(
    fixtureIds: readonly number[]
  ): Promise<Map<number, CachedFixtureDetailRecord>> {
    const out = new Map<number, CachedFixtureDetailRecord>();
    if (fixtureIds.length === 0) return out;
    try {
      const keys = Array.from(new Set(fixtureIds), fixtureDetailCacheKey);
      const rows = await this.db
        .select()
        .from(fixturesCache)
        .where(inArray(fixturesCache.cacheKey, keys));
      for (const row of rows) {
        const rec = toDetailRecord(row);
        if (rec) out.set(rec.fixtureId, rec);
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
      const rows = await this.db
        .select()
        .from(fixturesCache)
        .where(eq(fixturesCache.cacheKey, fixtureDetailCacheKey(fixtureId)))
        .limit(1);
      return toDetailRecord(rows[0]);
    } catch {
      return null;
    }
  }

  async updateFixtureDetail({
    fixtureId,
    fetchedAtMs,
    ttlMs,
    update,
  }: FixtureDetailUpdate): Promise<Match | null> {
    const cacheKey = fixtureDetailCacheKey(fixtureId);
    const row = await this.changeRow(cacheKey, (stored) => {
      if (stored && stored.fetchedAt.getTime() > fetchedAtMs) return null;
      const match = update((stored?.payload as Match | undefined) ?? null);
      return {
        cacheKey,
        kind: "FIXTURE_DETAIL",
        matchDate: match.utcDate?.slice(0, 10) ?? null,
        fixtureId,
        status: deriveSingleFixtureStatus(match),
        payload: match,
        fetchedAt: new Date(fetchedAtMs),
        expiresAt: ttlMs === null ? null : new Date(fetchedAtMs + ttlMs),
      };
    });
    return (row?.payload as Match | undefined) ?? null;
  }

  async patchFixturesInCachedDates(matches: readonly Match[]): Promise<void> {
    for (const [date, details] of groupByListDate(matches)) {
      await this.changeRow(dateCacheKey(date), (stored) => {
        const list = toDateRecord(stored);
        const patched = list && patchDateList(list, details);
        return patched && toDateRow(patched);
      });
    }
  }

  private async readListedDates(today: string): Promise<ReadonlyMap<string, string>> {
    const { first, last } = getMatchDateRange(today);
    const rows = await this.db
      .select({
        date: fixturesCache.matchDate,
        ids: sql<string[]>`jsonb_path_query_array(${fixturesCache.payload}, '$[*].id')`,
      })
      .from(fixturesCache)
      .where(
        and(eq(fixturesCache.kind, "DATE_LIST"), between(fixturesCache.matchDate, first, last))
      )
      // The newest list wins for a match that was moved to another date.
      .orderBy(fixturesCache.fetchedAt);
    return new Map(rows.flatMap(({ date, ids }) => (date ? ids.map((id) => [id, date]) : [])));
  }

  /** Concurrent callers share one read; a failed one is not kept. */
  private getListedDates(nowMs: number): Promise<ReadonlyMap<string, string>> {
    const today = kstDateKey(nowMs);
    const known = this.listedDates;
    if (known?.today === today && nowMs - known.readAtMs < LISTED_DATES_TTL_MS) return known.work;
    const entry = { today, readAtMs: nowMs, work: this.readListedDates(today) };
    this.listedDates = entry;
    entry.work.catch(() => {
      if (this.listedDates === entry) this.listedDates = null;
    });
    return entry.work;
  }

  async findListedMatch(matchId: string, nowMs: number): Promise<Match | null> {
    try {
      const date = (await this.getListedDates(nowMs)).get(matchId);
      const list = date ? await this.getStaleMatchesByDate(date) : null;
      return list?.matches.find(({ id }) => id === matchId) ?? null;
    } catch {
      return null;
    }
  }

  async listRecentCachedMatches(limit = 100): Promise<Match[]> {
    try {
      const rows = await this.db
        .select()
        .from(fixturesCache)
        .orderBy(desc(fixturesCache.fetchedAt))
        .limit(limit);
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
