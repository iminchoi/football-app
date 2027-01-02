import { and, eq, gt, gte, lt, lte, or } from "drizzle-orm";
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
  /** Changes nothing when the stored number is the better one (`replacesQuota`). */
  record(snapshot: ApiQuotaSnapshot): Promise<void>;
}

const PROVIDER = "api-football";
const DAY_MS = 24 * 60 * 60_000;
/** Answers overtake each other, and the clocks of two instances differ, by less than this. */
const MAX_DISORDER_MS = 5 * 60_000;
/** More calls than this at once are a reset or a larger plan, not answers out of order. */
const RESET_CALLS = 1_000;

/**
 * Whether `next` is the better number of remaining calls. Within a day the number only falls,
 * so of two reports that are close in time the smaller one is the later one, whatever their
 * times say, unless the provider gave new calls in between.
 */
export function replacesQuota(known: ApiQuotaSnapshot, next: ApiQuotaSnapshot): boolean {
  const aheadMs = next.observedAtMs - known.observedAtMs;
  const nextDayMs = Math.floor(next.observedAtMs / DAY_MS) * DAY_MS;
  if (known.observedAtMs < nextDayMs) return true;
  if (aheadMs >= 0) {
    return (
      next.remaining <= known.remaining ||
      next.remaining >= known.remaining + RESET_CALLS ||
      aheadMs >= MAX_DISORDER_MS
    );
  }
  return (
    known.observedAtMs < nextDayMs + DAY_MS &&
    aheadMs >= -MAX_DISORDER_MS &&
    next.remaining < known.remaining &&
    next.remaining > known.remaining - RESET_CALLS
  );
}

/** `replacesQuota` with the stored row as the known number. */
function isReplacedBy({ remaining, observedAtMs }: ApiQuotaSnapshot) {
  const stored = apiProviderQuotas;
  const at = (ms: number) => new Date(ms);
  const nextDayMs = Math.floor(observedAtMs / DAY_MS) * DAY_MS;
  return or(
    lt(stored.observedAt, at(nextDayMs)),
    and(
      lte(stored.observedAt, at(observedAtMs)),
      or(
        gte(stored.remaining, remaining),
        lte(stored.remaining, remaining - RESET_CALLS),
        lte(stored.observedAt, at(observedAtMs - MAX_DISORDER_MS))
      )
    ),
    and(
      gt(stored.observedAt, at(observedAtMs)),
      lt(stored.observedAt, at(nextDayMs + DAY_MS)),
      lte(stored.observedAt, at(observedAtMs + MAX_DISORDER_MS)),
      gt(stored.remaining, remaining),
      lt(stored.remaining, remaining + RESET_CALLS)
    )
  );
}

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

  async record(snapshot: ApiQuotaSnapshot): Promise<void> {
    const { remaining, observedAtMs } = snapshot;
    const observedAt = new Date(observedAtMs);
    await this.db
      .insert(apiProviderQuotas)
      .values({ provider: PROVIDER, remaining, observedAt })
      .onConflictDoUpdate({
        target: apiProviderQuotas.provider,
        set: { remaining, observedAt },
        setWhere: isReplacedBy(snapshot),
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
