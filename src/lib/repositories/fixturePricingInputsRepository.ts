import { and, eq, inArray } from "drizzle-orm";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import { fixturePricingInputs } from "../../db/schema.ts";
import type { FixturePricingInputs } from "../fixtureRates.ts";
import { MATCH_PRICING_CONFIG } from "../matchPricingConfig.ts";
import { resolveMatchClock } from "../matchSync.ts";
import type { Match } from "../../types/index.ts";

/**
 * Pricing inputs per fixture and pricing version. The first stored inputs stay, because
 * prices of a running match must not change with later data. Storage failures are thrown.
 */
export interface FixturePricingInputsRepository {
  readonly kind: "memory" | "postgres";
  /** True when the inputs were stored, false when the fixture already had some. */
  insertIfAbsent(inputs: FixturePricingInputs): Promise<boolean>;
  /** By fixture id; a fixture without inputs of `version` is left out. */
  listByFixtureIds(
    ids: readonly number[],
    version: string
  ): Promise<Map<number, FixturePricingInputs>>;
}

/**
 * In-memory implementation used when `DATABASE_URL` is unset and in unit tests.
 * Shared through `globalThis` so every route bundle sees the same rows.
 */
export class MemoryFixturePricingInputsRepository implements FixturePricingInputsRepository {
  readonly kind = "memory" as const;
  private readonly rows = new Map<string, FixturePricingInputs>();

  async insertIfAbsent(inputs: FixturePricingInputs): Promise<boolean> {
    const key = `${inputs.fixtureId}:${inputs.rates.version}`;
    if (this.rows.has(key)) return false;
    this.rows.set(key, structuredClone(inputs));
    return true;
  }

  async listByFixtureIds(
    ids: readonly number[],
    version: string
  ): Promise<Map<number, FixturePricingInputs>> {
    const found = new Map<number, FixturePricingInputs>();
    for (const id of ids) {
      const row = this.rows.get(`${id}:${version}`);
      if (row) found.set(id, structuredClone(row));
    }
    return found;
  }

  clear(): void {
    this.rows.clear();
  }
}

/** Supabase PostgreSQL + Drizzle implementation. */
export class PostgresFixturePricingInputsRepository implements FixturePricingInputsRepository {
  readonly kind = "postgres" as const;
  private readonly db: PitchTradeDb;

  constructor(db: PitchTradeDb) {
    this.db = db;
  }

  async insertIfAbsent(inputs: FixturePricingInputs): Promise<boolean> {
    const inserted = await this.db
      .insert(fixturePricingInputs)
      .values({
        fixtureId: inputs.fixtureId,
        pricingVersion: inputs.rates.version,
        apiLeagueId: inputs.apiLeagueId,
        season: inputs.season,
        homeMatches: inputs.homeMatches,
        awayMatches: inputs.awayMatches,
        ratesJson: inputs.rates,
        computedAt: new Date(inputs.computedAtMs),
      })
      .onConflictDoNothing({
        target: [fixturePricingInputs.fixtureId, fixturePricingInputs.pricingVersion],
      })
      .returning({ fixtureId: fixturePricingInputs.fixtureId });
    return inserted.length > 0;
  }

  async listByFixtureIds(
    ids: readonly number[],
    version: string
  ): Promise<Map<number, FixturePricingInputs>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select()
      .from(fixturePricingInputs)
      .where(
        and(
          inArray(fixturePricingInputs.fixtureId, [...ids]),
          eq(fixturePricingInputs.pricingVersion, version)
        )
      );
    return new Map(
      rows.map((row) => [
        row.fixtureId,
        {
          fixtureId: row.fixtureId,
          apiLeagueId: row.apiLeagueId,
          season: row.season,
          homeMatches: row.homeMatches,
          awayMatches: row.awayMatches,
          rates: row.ratesJson,
          computedAtMs: row.computedAt.getTime(),
        },
      ])
    );
  }
}

const GLOBAL_MEMORY_PRICING_INPUTS_SYMBOL = Symbol.for(
  "pitchtrade.defaultMemoryFixturePricingInputsRepo"
);

function getGlobalMemoryRepository(): MemoryFixturePricingInputsRepository {
  const g = globalThis as Record<symbol, MemoryFixturePricingInputsRepository | undefined>;
  return (g[GLOBAL_MEMORY_PRICING_INPUTS_SYMBOL] ??= new MemoryFixturePricingInputsRepository());
}

const postgresRepoByDb = new WeakMap<PitchTradeDb, PostgresFixturePricingInputsRepository>();

/** Postgres repository when `DATABASE_URL` is configured, otherwise the shared memory one. */
export function getDefaultFixturePricingInputsRepository(
  rawUrl: string | undefined = process.env.DATABASE_URL
): FixturePricingInputsRepository {
  const db = getDb(rawUrl);
  if (!db) return getGlobalMemoryRepository();
  const cached = postgresRepoByDb.get(db);
  if (cached) return cached;
  const created = new PostgresFixturePricingInputsRepository(db);
  postgresRepoByDb.set(db, created);
  return created;
}

/**
 * The matches with their stored rates as `pricingRates`. A fixture without a row has neutral
 * rates; when the rows cannot be read, `areRatesUnknown` keeps the match from being priced.
 */
export async function attachPricingRates(
  matches: readonly Match[],
  repo: FixturePricingInputsRepository = getDefaultFixturePricingInputsRepository()
): Promise<Match[]> {
  // Before kickoff the price is the base price.
  const fixtureIdOf = (match: Match) =>
    resolveMatchClock(match).isUpcoming ? undefined : /^af-([1-9]\d*)$/.exec(match.id)?.[1];
  const ids = matches.flatMap((match) => fixtureIdOf(match) ?? []).map(Number);
  if (ids.length === 0) return [...matches];

  let rows: Map<number, FixturePricingInputs> | undefined;
  try {
    rows = await repo.listByFixtureIds(ids, MATCH_PRICING_CONFIG.version);
  } catch (err) {
    console.error("[attachPricingRates]", err);
  }
  return matches.map((match) => {
    const id = fixtureIdOf(match);
    if (id === undefined) return match;
    const attached = { ...match };
    delete attached.pricingRates;
    delete attached.areRatesUnknown;
    const row = rows?.get(Number(id));
    if (row) attached.pricingRates = row.rates;
    if (!rows) attached.areRatesUnknown = true;
    return attached;
  });
}

export function clearDefaultFixturePricingInputsRepositoryForTesting(): void {
  getGlobalMemoryRepository().clear();
}
