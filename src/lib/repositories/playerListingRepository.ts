import { and, eq, inArray } from "drizzle-orm";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import { playerListings } from "../../db/schema.ts";
import type { Match } from "../../types/index.ts";
import {
  attachListedBasePrices,
  buildInitialListing,
  collectListingCandidates,
  resolveProvisionalListingUpdate,
  type PlayerListingCandidate,
  type PlayerListingRecord,
} from "../playerListing.ts";

/** Rows per `IN (...)` query, well under PostgreSQL's bind-parameter limit. */
const QUERY_CHUNK_SIZE = 500;
/**
 * Short memory TTL for provisional listings when the incoming candidate does not
 * finalize them; prevents repeated DB reads on 20s polling while still picking up
 * freezes made by orders on another instance. Final (`isProvisional === false`)
 * listings are immutable and cached until `MAX_FINAL_CACHE_ENTRIES`.
 */
const PROVISIONAL_CACHE_TTL_MS = 60_000;
const MAX_FINAL_CACHE_ENTRIES = 10_000;

/**
 * Outcome of checking a listing inside an order transaction:
 * - `none`: the player has no listing (static demo or synthetic player).
 * - `ok`: the order's base price matches; the caller then freezes the listing.
 * - `mismatch`: a provisional recompute changed the price after verification.
 */
export type ListingFillCheck =
  | { status: "none" }
  | { status: "ok"; record: PlayerListingRecord }
  | { status: "mismatch"; record: PlayerListingRecord };

export interface PlayerListingRepository {
  readonly kind: "memory" | "postgres";
  /**
   * Create missing listings, recompute provisional ones a candidate improves,
   * and return the stored record of every candidate. Returns an empty map if
   * storage fails, so callers fall back to the formula.
   */
  ensureListings(
    candidates: readonly PlayerListingCandidate[]
  ): Promise<Map<string, PlayerListingRecord>>;
  getListing(playerId: string): Promise<PlayerListingRecord | null>;
  /** Stored listings for `playerIds` (missing ids are absent); read-only, never creates rows. */
  getListingsByIds(
    playerIds: readonly string[]
  ): Promise<Map<string, PlayerListingRecord>>;
}

function dedupeCandidates(
  candidates: readonly PlayerListingCandidate[]
): PlayerListingCandidate[] {
  const byId = new Map<string, PlayerListingCandidate>();
  for (const c of candidates) {
    if (!byId.has(c.playerId)) byId.set(c.playerId, c);
  }
  return Array.from(byId.values());
}

/** Compare the order's verified base price with a stored listing (10P rounding). */
export function checkListingForFill(
  record: PlayerListingRecord | null | undefined,
  orderBasePrice: number
): ListingFillCheck {
  if (!record) return { status: "none" };
  const orderBase = Math.round(orderBasePrice / 10) * 10;
  return record.basePrice === orderBase
    ? { status: "ok", record }
    : { status: "mismatch", record };
}

/**
 * In-memory implementation used when `DATABASE_URL` is unset and in unit tests.
 * Shared through `globalThis` so `/api/matches` and `/api/orders` see the same rows.
 */
export class MemoryPlayerListingRepository implements PlayerListingRepository {
  readonly kind = "memory" as const;
  private readonly records = new Map<string, PlayerListingRecord>();

  async ensureListings(
    candidates: readonly PlayerListingCandidate[]
  ): Promise<Map<string, PlayerListingRecord>> {
    const out = new Map<string, PlayerListingRecord>();
    for (const candidate of dedupeCandidates(candidates)) {
      const existing = this.records.get(candidate.playerId);
      const next = existing
        ? resolveProvisionalListingUpdate(existing, candidate) ?? existing
        : buildInitialListing(candidate);
      this.records.set(candidate.playerId, next);
      out.set(candidate.playerId, { ...next });
    }
    return out;
  }

  async getListing(playerId: string): Promise<PlayerListingRecord | null> {
    return this.getListingSync(playerId);
  }

  async getListingsByIds(
    playerIds: readonly string[]
  ): Promise<Map<string, PlayerListingRecord>> {
    const out = new Map<string, PlayerListingRecord>();
    for (const playerId of new Set(playerIds)) {
      const rec = this.records.get(playerId);
      if (rec) out.set(playerId, { ...rec });
    }
    return out;
  }

  getListingSync(playerId: string): PlayerListingRecord | null {
    const rec = this.records.get(playerId);
    return rec ? { ...rec } : null;
  }

  /** Freeze a listing after a filled order (file ledger runs this inside its user lock). */
  freezeListingSync(playerId: string): void {
    const rec = this.records.get(playerId);
    if (rec && rec.isProvisional) {
      this.records.set(playerId, { ...rec, isProvisional: false });
    }
  }

  clear(): void {
    this.records.clear();
  }
}

export function mapDbPlayerListingRow(
  row: typeof playerListings.$inferSelect
): PlayerListingRecord {
  return {
    playerId: row.playerId,
    basePrice: Number(row.basePrice),
    listedLeagueId: row.listedLeagueId,
    listedAge: row.listedAge,
    isProvisional: row.isProvisional,
  };
}

/** Supabase PostgreSQL + Drizzle implementation backed by `player_listings`. */
export class PostgresPlayerListingRepository implements PlayerListingRepository {
  readonly kind = "postgres" as const;
  private readonly db: PitchTradeDb;
  private readonly nowFn: () => number;
  private readonly finalCache = new Map<string, PlayerListingRecord>();
  private readonly provisionalCache = new Map<
    string,
    { record: PlayerListingRecord; cachedAtMs: number }
  >();

  constructor(db: PitchTradeDb, nowFn: () => number = Date.now) {
    this.db = db;
    this.nowFn = nowFn;
  }

  private rememberRecord(record: PlayerListingRecord, nowMs: number): void {
    const copy = { ...record };
    if (!copy.isProvisional) {
      this.provisionalCache.delete(copy.playerId);
      if (this.finalCache.size >= MAX_FINAL_CACHE_ENTRIES && !this.finalCache.has(copy.playerId)) {
        this.finalCache.clear();
      }
      this.finalCache.set(copy.playerId, copy);
      return;
    }
    this.provisionalCache.set(copy.playerId, { record: copy, cachedAtMs: nowMs });
  }

  async ensureListings(
    candidates: readonly PlayerListingCandidate[]
  ): Promise<Map<string, PlayerListingRecord>> {
    const out = new Map<string, PlayerListingRecord>();
    const unique = dedupeCandidates(candidates);
    const nowMs = this.nowFn();
    const toFetch: PlayerListingCandidate[] = [];

    for (const candidate of unique) {
      const finalCached = this.finalCache.get(candidate.playerId);
      if (finalCached) {
        out.set(candidate.playerId, { ...finalCached });
        continue;
      }
      const provCached = this.provisionalCache.get(candidate.playerId);
      if (
        provCached &&
        nowMs - provCached.cachedAtMs < PROVISIONAL_CACHE_TTL_MS &&
        resolveProvisionalListingUpdate(provCached.record, candidate) === null
      ) {
        out.set(candidate.playerId, { ...provCached.record });
        continue;
      }
      toFetch.push(candidate);
    }

    if (toFetch.length === 0) return out;

    try {
      for (let i = 0; i < toFetch.length; i += QUERY_CHUNK_SIZE) {
        const chunk = toFetch.slice(i, i + QUERY_CHUNK_SIZE);
        const ids = chunk.map((c) => c.playerId);
        const nowDate = new Date(nowMs);

        // Read existing rows first so steady-state polling performs zero writes.
        const existingRows = await this.db
          .select()
          .from(playerListings)
          .where(inArray(playerListings.playerId, ids));
        const rowsById = new Map<string, typeof playerListings.$inferSelect>(
          existingRows.map((row) => [row.playerId, row])
        );

        const missing = chunk.filter((c) => !rowsById.has(c.playerId));
        if (missing.length > 0) {
          // First writer wins; concurrent loaders read back the winning row below.
          await this.db
            .insert(playerListings)
            .values(
              missing.map((c) => {
                const rec = buildInitialListing(c);
                return {
                  playerId: rec.playerId,
                  basePrice: rec.basePrice,
                  listedLeagueId: rec.listedLeagueId,
                  listedAge: rec.listedAge,
                  isProvisional: rec.isProvisional,
                  createdAt: nowDate,
                  updatedAt: nowDate,
                };
              })
            )
            .onConflictDoNothing({ target: playerListings.playerId });

          const insertedRows = await this.db
            .select()
            .from(playerListings)
            .where(
              inArray(
                playerListings.playerId,
                missing.map((c) => c.playerId)
              )
            );
          for (const row of insertedRows) {
            rowsById.set(row.playerId, row);
          }
        }

        const candidateById = new Map(chunk.map((c) => [c.playerId, c]));
        const provisionalUpdates: Array<{
          stored: PlayerListingRecord;
          update: PlayerListingRecord;
        }> = [];

        for (const row of rowsById.values()) {
          const stored = mapDbPlayerListingRow(row);
          const candidate = candidateById.get(stored.playerId);
          const update = candidate
            ? resolveProvisionalListingUpdate(stored, candidate)
            : null;
          if (!update) {
            this.rememberRecord(stored, nowMs);
            out.set(stored.playerId, stored);
            continue;
          }
          provisionalUpdates.push({ stored, update });
        }

        if (provisionalUpdates.length > 0) {
          const resolvedUpdates = await Promise.all(
            provisionalUpdates.map(async ({ stored, update }) => {
              // `is_provisional = true` guard: an order that froze the row meanwhile wins.
              const updated = await this.db
                .update(playerListings)
                .set({
                  basePrice: update.basePrice,
                  listedLeagueId: update.listedLeagueId,
                  listedAge: update.listedAge,
                  isProvisional: update.isProvisional,
                  updatedAt: nowDate,
                })
                .where(
                  and(
                    eq(playerListings.playerId, stored.playerId),
                    eq(playerListings.isProvisional, true)
                  )
                )
                .returning();
              if (updated[0]) {
                return mapDbPlayerListingRow(updated[0]);
              }
              const fresh = await this.getListing(stored.playerId);
              return fresh ?? stored;
            })
          );
          for (const record of resolvedUpdates) {
            this.rememberRecord(record, nowMs);
            out.set(record.playerId, record);
          }
        }
      }
    } catch {
      return new Map();
    }
    return out;
  }

  async getListing(playerId: string): Promise<PlayerListingRecord | null> {
    try {
      const rows = await this.db
        .select()
        .from(playerListings)
        .where(eq(playerListings.playerId, playerId))
        .limit(1);
      return rows[0] ? mapDbPlayerListingRow(rows[0]) : null;
    } catch {
      return null;
    }
  }

  async getListingsByIds(
    playerIds: readonly string[]
  ): Promise<Map<string, PlayerListingRecord>> {
    const out = new Map<string, PlayerListingRecord>();
    const unique = Array.from(new Set(playerIds.filter(Boolean)));
    if (unique.length === 0) return out;
    for (let i = 0; i < unique.length; i += QUERY_CHUNK_SIZE) {
      const ids = unique.slice(i, i + QUERY_CHUNK_SIZE);
      const rows = await this.db
        .select()
        .from(playerListings)
        .where(inArray(playerListings.playerId, ids));
      for (const row of rows) {
        const rec = mapDbPlayerListingRow(row);
        out.set(rec.playerId, rec);
      }
    }
    return out;
  }
}

const GLOBAL_MEMORY_LISTING_SYMBOL = Symbol.for(
  "pitchtrade.defaultMemoryPlayerListingRepo"
);

export function getGlobalMemoryPlayerListingRepository(): MemoryPlayerListingRepository {
  const g = globalThis as Record<
    symbol,
    MemoryPlayerListingRepository | undefined
  >;
  if (!g[GLOBAL_MEMORY_LISTING_SYMBOL]) {
    g[GLOBAL_MEMORY_LISTING_SYMBOL] = new MemoryPlayerListingRepository();
  }
  return g[GLOBAL_MEMORY_LISTING_SYMBOL]!;
}

const postgresRepoByDb = new WeakMap<
  PitchTradeDb,
  PostgresPlayerListingRepository
>();

/** Postgres repository when `DATABASE_URL` is configured, otherwise the shared memory one. */
export function getDefaultPlayerListingRepository(
  rawUrl: string | undefined = process.env.DATABASE_URL
): PlayerListingRepository {
  const db = getDb(rawUrl);
  if (!db) return getGlobalMemoryPlayerListingRepository();
  const cached = postgresRepoByDb.get(db);
  if (cached) return cached;
  const created = new PostgresPlayerListingRepository(db);
  postgresRepoByDb.set(db, created);
  return created;
}

export function clearDefaultPlayerListingRepositoryForTesting(): void {
  getGlobalMemoryPlayerListingRepository().clear();
}

/** List every live-API lineup player in `matches` and attach the stored base prices. */
export async function applyPlayerListings(
  matches: readonly Match[],
  repo: PlayerListingRepository = getDefaultPlayerListingRepository()
): Promise<Match[]> {
  const candidates = collectListingCandidates(matches);
  if (candidates.length === 0) return [...matches];
  const listings = await repo.ensureListings(candidates);
  return attachListedBasePrices(matches, listings);
}
