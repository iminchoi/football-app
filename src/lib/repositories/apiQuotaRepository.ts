import { eq, lt } from "drizzle-orm";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import { apiProviderQuotas } from "../../db/schema.ts";

/** Calls left for the day (UTC) of `observedAtMs`, as the provider reported them then. */
export interface ApiQuotaSnapshot {
  remaining: number;
  observedAtMs: number;
}

/** The last reported number of remaining API-Football calls, shared by all server instances. */
export interface ApiQuotaRepository {
  read(): Promise<ApiQuotaSnapshot | null>;
  /** Changes nothing when a newer number is stored. */
  record(snapshot: ApiQuotaSnapshot): Promise<void>;
}

const PROVIDER = "api-football";

export class PostgresApiQuotaRepository implements ApiQuotaRepository {
  private readonly db: PitchTradeDb;

  constructor(db: PitchTradeDb) {
    this.db = db;
  }

  async read(): Promise<ApiQuotaSnapshot | null> {
    const [row] = await this.db
      .select()
      .from(apiProviderQuotas)
      .where(eq(apiProviderQuotas.provider, PROVIDER))
      .limit(1);
    return row ? { remaining: row.remaining, observedAtMs: row.observedAt.getTime() } : null;
  }

  async record({ remaining, observedAtMs }: ApiQuotaSnapshot): Promise<void> {
    const observedAt = new Date(observedAtMs);
    await this.db
      .insert(apiProviderQuotas)
      .values({ provider: PROVIDER, remaining, observedAt })
      .onConflictDoUpdate({
        target: apiProviderQuotas.provider,
        set: { remaining, observedAt },
        setWhere: lt(apiProviderQuotas.observedAt, observedAt),
      });
  }
}

/** Null without `DATABASE_URL`: one process then shares the number through its memory. */
export function getDefaultApiQuotaRepository(
  rawUrl: string | undefined = process.env.DATABASE_URL
): ApiQuotaRepository | null {
  const db = getDb(rawUrl);
  return db ? new PostgresApiQuotaRepository(db) : null;
}
