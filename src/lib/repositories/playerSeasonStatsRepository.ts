import { and, eq, getTableColumns, isNotNull, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import {
  leagueRadarRuns,
  playerSeasonStats,
  seasonFixtureLineups,
  type DbPlayerSeasonStats,
} from "../../db/schema.ts";
import {
  roundToTwoDecimals,
  type FixtureLineupStarts,
  type PlayerRadarSnapshot,
  type SeasonFixtureRecord,
} from "../radarPercentile.ts";

/** Last refresh of one league. */
export interface LeagueRadarRun {
  apiLeagueId: number;
  canonicalLeagueId: string;
  leagueName: string;
  season: number;
  seasonLabel: string;
  playerCount: number;
  qualifiedCount: number;
  pagesFetched: number;
  lineupFixturesCount: number;
  /** Epoch milliseconds; null while the league has no completed refresh. */
  lastRefreshedAt: number | null;
}

/** Stored snapshot; timestamps are epoch milliseconds. */
export interface PlayerSeasonStatsRecord extends PlayerRadarSnapshot {
  computedAt: number;
  updatedAt: number;
}

export interface LeagueSeasonSnapshotInput {
  run: LeagueRadarRun & { lastRefreshedAt: number };
  /** Every player of `run.apiLeagueId` and `run.season`; stored rows not listed are deleted. */
  snapshots: readonly PlayerRadarSnapshot[];
  /** Each replaces the stored row of its fixture. */
  newLineups: readonly FixtureLineupStarts[];
}

/**
 * Season statistics storage. Unlike the cache repositories, failures are thrown: an
 * empty answer would make the refresh job request a whole season again.
 */
export interface PlayerSeasonStatsRepository {
  readonly kind: "memory" | "postgres";
  /** Store lineups, player rows, and the run together, or nothing at all. */
  replaceLeagueSeasonSnapshot(input: LeagueSeasonSnapshotInput): Promise<void>;
  listLeagueRadarRuns(): Promise<LeagueRadarRun[]>;
  listSeasonFixtureLineupIds(apiLeagueId: number, season: number): Promise<number[]>;
  listSeasonFixtureLineups(
    apiLeagueId: number,
    season: number
  ): Promise<FixtureLineupStarts[]>;
  /** Records of the season's finished fixtures; one without a record is left out. */
  listSeasonFixtureRecords(
    apiLeagueId: number,
    season: number
  ): Promise<SeasonFixtureRecord[]>;
  /**
   * Latest season of `preferredCanonicalLeagueId` when the player has one there
   * (a transferred player has rows in several leagues), otherwise the latest season
   * overall, with most minutes first.
   */
  findLatestForPlayer(
    playerId: string,
    preferredCanonicalLeagueId?: string
  ): Promise<PlayerSeasonStatsRecord | null>;
}

function pickLatest(
  records: readonly PlayerSeasonStatsRecord[],
  preferredCanonicalLeagueId?: string
): PlayerSeasonStatsRecord | null {
  const preferred = records.filter(
    (record) => record.canonicalLeagueId === preferredCanonicalLeagueId
  );
  const [latest] = [...(preferred.length > 0 ? preferred : records)].sort(
    (a, b) =>
      b.season - a.season ||
      b.stats.minutes - a.stats.minutes ||
      b.updatedAt - a.updatedAt
  );
  return latest ?? null;
}

/**
 * In-memory implementation used when `DATABASE_URL` is unset and in unit tests.
 * Shared through `globalThis` so every route bundle sees the same rows.
 */
export class MemoryPlayerSeasonStatsRepository implements PlayerSeasonStatsRepository {
  readonly kind = "memory" as const;
  private players: PlayerSeasonStatsRecord[] = [];
  private readonly runs = new Map<number, LeagueRadarRun>();
  private readonly lineups = new Map<
    number,
    FixtureLineupStarts & { apiLeagueId: number; season: number }
  >();

  async replaceLeagueSeasonSnapshot(input: LeagueSeasonSnapshotInput): Promise<void> {
    const { run, snapshots, newLineups } = structuredClone(input);
    const { apiLeagueId, season, lastRefreshedAt } = run;
    for (const lineup of newLineups) {
      this.lineups.set(lineup.fixtureId, { ...lineup, apiLeagueId, season });
    }
    this.players = [
      ...this.players.filter(
        (row) => row.apiLeagueId !== apiLeagueId || row.season !== season
      ),
      ...snapshots.map((snapshot) => ({
        ...snapshot,
        computedAt: lastRefreshedAt,
        updatedAt: lastRefreshedAt,
      })),
    ];
    this.runs.set(apiLeagueId, run);
  }

  async listLeagueRadarRuns(): Promise<LeagueRadarRun[]> {
    return structuredClone([...this.runs.values()]);
  }

  async listSeasonFixtureLineupIds(
    apiLeagueId: number,
    season: number
  ): Promise<number[]> {
    return (await this.listSeasonFixtureLineups(apiLeagueId, season)).map(
      (lineup) => lineup.fixtureId
    );
  }

  async listSeasonFixtureLineups(
    apiLeagueId: number,
    season: number
  ): Promise<FixtureLineupStarts[]> {
    return [...this.lineups.values()]
      .filter((row) => row.apiLeagueId === apiLeagueId && row.season === season)
      .map(({ fixtureId, starts, record }) =>
        structuredClone({ fixtureId, starts, ...(record ? { record } : {}) })
      );
  }

  async listSeasonFixtureRecords(
    apiLeagueId: number,
    season: number
  ): Promise<SeasonFixtureRecord[]> {
    const lineups = await this.listSeasonFixtureLineups(apiLeagueId, season);
    return lineups.flatMap(({ record }) => (record ? [record] : []));
  }

  async findLatestForPlayer(
    playerId: string,
    preferredCanonicalLeagueId?: string
  ): Promise<PlayerSeasonStatsRecord | null> {
    const rows = this.players.filter((row) => row.playerId === playerId);
    return structuredClone(pickLatest(rows, preferredCanonicalLeagueId));
  }

  clear(): void {
    this.players = [];
    this.runs.clear();
    this.lineups.clear();
  }
}

function toPlayerRow(
  snapshot: PlayerRadarSnapshot,
  refreshedAt: Date
): typeof playerSeasonStats.$inferInsert {
  const { stats, radar } = snapshot;
  return {
    playerId: snapshot.playerId,
    apiLeagueId: snapshot.apiLeagueId,
    season: snapshot.season,
    externalPlayerId: snapshot.externalPlayerId,
    canonicalLeagueId: snapshot.canonicalLeagueId,
    leagueName: snapshot.leagueName,
    seasonLabel: snapshot.seasonLabel,
    playerName: snapshot.playerName,
    teamName: snapshot.teamName,
    apiPosition: snapshot.apiPosition,
    detailedPosition: snapshot.detailedPosition,
    profileKey: snapshot.profileKey,
    appearances: stats.appearances,
    minutes: stats.minutes,
    goals: stats.goals,
    assists: stats.assists,
    rating: stats.rating === null ? null : roundToTwoDecimals(stats.rating),
    radarStatus: snapshot.radarStatus,
    poolLabel: radar?.poolLabel ?? null,
    poolSize: radar?.poolSize ?? null,
    rawStatsJson: stats,
    radarAxesJson: radar?.axes ?? null,
    computedAt: refreshedAt,
    updatedAt: refreshedAt,
  };
}

function fromPlayerRow(row: DbPlayerSeasonStats): PlayerSeasonStatsRecord {
  const { poolLabel, poolSize, radarAxesJson: axes } = row;
  return {
    playerId: row.playerId,
    externalPlayerId: row.externalPlayerId,
    apiLeagueId: row.apiLeagueId,
    canonicalLeagueId: row.canonicalLeagueId,
    leagueName: row.leagueName,
    season: row.season,
    seasonLabel: row.seasonLabel,
    playerName: row.playerName,
    teamName: row.teamName,
    apiPosition: row.apiPosition,
    detailedPosition: row.detailedPosition,
    profileKey: row.profileKey,
    stats: row.rawStatsJson,
    radarStatus: row.radarStatus,
    radar:
      poolLabel !== null && poolSize !== null && axes !== null
        ? {
            poolLabel,
            poolSize,
            axes,
            canDrawHexagon: axes.every((axis) => axis.value !== null),
          }
        : null,
    computedAt: row.computedAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

/** `SET` clause that overwrites every column with the row proposed for insertion. */
function excludedColumns(table: PgTable): Record<string, SQL> {
  return Object.fromEntries(
    Object.entries(getTableColumns(table)).map(([key, column]) => [
      key,
      sql`excluded.${sql.identifier(column.name)}`,
    ])
  );
}

/** Rows per `INSERT`; PostgreSQL accepts at most 65,535 bind parameters per statement. */
const INSERT_CHUNK_SIZE = 500;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** Supabase PostgreSQL + Drizzle implementation. */
export class PostgresPlayerSeasonStatsRepository implements PlayerSeasonStatsRepository {
  readonly kind = "postgres" as const;
  private readonly db: PitchTradeDb;

  constructor(db: PitchTradeDb) {
    this.db = db;
  }

  async replaceLeagueSeasonSnapshot({
    run,
    snapshots,
    newLineups,
  }: LeagueSeasonSnapshotInput): Promise<void> {
    const { apiLeagueId, season } = run;
    const refreshedAt = new Date(run.lastRefreshedAt);
    await this.db.transaction(async (tx) => {
      // Two refreshes that replace the same rows at once would mix their results or deadlock.
      // The timeout frees the connection when the one before hangs; the next cron run tries again.
      const lockKey = `radar:${apiLeagueId}:${season}`;
      await tx.execute(
        sql`select set_config('lock_timeout', '10s', true), pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`
      );

      for (const lineups of chunk(newLineups, INSERT_CHUNK_SIZE)) {
        await tx
          .insert(seasonFixtureLineups)
          .values(
            lineups.map(({ fixtureId, starts, record }) => ({
              fixtureId,
              apiLeagueId,
              season,
              startsJson: starts,
              recordJson: record ?? null,
              fetchedAt: refreshedAt,
            }))
          )
          .onConflictDoUpdate({
            target: seasonFixtureLineups.fixtureId,
            set: excludedColumns(seasonFixtureLineups),
          });
      }

      await tx
        .delete(playerSeasonStats)
        .where(
          and(
            eq(playerSeasonStats.apiLeagueId, apiLeagueId),
            eq(playerSeasonStats.season, season)
          )
        );
      for (const rows of chunk(snapshots, INSERT_CHUNK_SIZE)) {
        await tx
          .insert(playerSeasonStats)
          .values(rows.map((snapshot) => toPlayerRow(snapshot, refreshedAt)))
          .onConflictDoUpdate({
            target: [
              playerSeasonStats.playerId,
              playerSeasonStats.apiLeagueId,
              playerSeasonStats.season,
            ],
            set: excludedColumns(playerSeasonStats),
          });
      }

      const runRow = { ...run, lastRefreshedAt: refreshedAt, updatedAt: refreshedAt };
      await tx
        .insert(leagueRadarRuns)
        .values(runRow)
        .onConflictDoUpdate({ target: leagueRadarRuns.apiLeagueId, set: runRow });
    });
  }

  async listLeagueRadarRuns(): Promise<LeagueRadarRun[]> {
    const rows = await this.db.select().from(leagueRadarRuns);
    return rows.map((row) => ({
      apiLeagueId: row.apiLeagueId,
      canonicalLeagueId: row.canonicalLeagueId,
      leagueName: row.leagueName,
      season: row.season,
      seasonLabel: row.seasonLabel,
      playerCount: row.playerCount,
      qualifiedCount: row.qualifiedCount,
      pagesFetched: row.pagesFetched,
      lineupFixturesCount: row.lineupFixturesCount,
      lastRefreshedAt: row.lastRefreshedAt?.getTime() ?? null,
    }));
  }

  async listSeasonFixtureLineupIds(
    apiLeagueId: number,
    season: number
  ): Promise<number[]> {
    const rows = await this.db
      .select({ fixtureId: seasonFixtureLineups.fixtureId })
      .from(seasonFixtureLineups)
      .where(
        and(
          eq(seasonFixtureLineups.apiLeagueId, apiLeagueId),
          eq(seasonFixtureLineups.season, season)
        )
      );
    return rows.map((row) => row.fixtureId);
  }

  async listSeasonFixtureLineups(
    apiLeagueId: number,
    season: number
  ): Promise<FixtureLineupStarts[]> {
    const rows = await this.db
      .select({
        fixtureId: seasonFixtureLineups.fixtureId,
        starts: seasonFixtureLineups.startsJson,
        record: seasonFixtureLineups.recordJson,
      })
      .from(seasonFixtureLineups)
      .where(
        and(
          eq(seasonFixtureLineups.apiLeagueId, apiLeagueId),
          eq(seasonFixtureLineups.season, season)
        )
      );
    return rows.map(({ fixtureId, starts, record }) => ({
      fixtureId,
      starts,
      ...(record ? { record } : {}),
    }));
  }

  async listSeasonFixtureRecords(
    apiLeagueId: number,
    season: number
  ): Promise<SeasonFixtureRecord[]> {
    const rows = await this.db
      .select({ record: seasonFixtureLineups.recordJson })
      .from(seasonFixtureLineups)
      .where(
        and(
          eq(seasonFixtureLineups.apiLeagueId, apiLeagueId),
          eq(seasonFixtureLineups.season, season),
          isNotNull(seasonFixtureLineups.recordJson)
        )
      );
    return rows.flatMap(({ record }) => (record ? [record] : []));
  }

  async findLatestForPlayer(
    playerId: string,
    preferredCanonicalLeagueId?: string
  ): Promise<PlayerSeasonStatsRecord | null> {
    const rows = await this.db
      .select()
      .from(playerSeasonStats)
      .where(eq(playerSeasonStats.playerId, playerId));
    return pickLatest(rows.map(fromPlayerRow), preferredCanonicalLeagueId);
  }
}

const GLOBAL_MEMORY_SEASON_STATS_SYMBOL = Symbol.for(
  "pitchtrade.defaultMemoryPlayerSeasonStatsRepo"
);

function getGlobalMemoryPlayerSeasonStatsRepository(): MemoryPlayerSeasonStatsRepository {
  const g = globalThis as Record<
    symbol,
    MemoryPlayerSeasonStatsRepository | undefined
  >;
  return (g[GLOBAL_MEMORY_SEASON_STATS_SYMBOL] ??= new MemoryPlayerSeasonStatsRepository());
}

const postgresRepoByDb = new WeakMap<
  PitchTradeDb,
  PostgresPlayerSeasonStatsRepository
>();

/** Postgres repository when `DATABASE_URL` is configured, otherwise the shared memory one. */
export function getDefaultPlayerSeasonStatsRepository(
  rawUrl: string | undefined = process.env.DATABASE_URL
): PlayerSeasonStatsRepository {
  const db = getDb(rawUrl);
  if (!db) return getGlobalMemoryPlayerSeasonStatsRepository();
  const cached = postgresRepoByDb.get(db);
  if (cached) return cached;
  const created = new PostgresPlayerSeasonStatsRepository(db);
  postgresRepoByDb.set(db, created);
  return created;
}

export function clearDefaultPlayerSeasonStatsRepositoryForTesting(): void {
  getGlobalMemoryPlayerSeasonStatsRepository().clear();
}
