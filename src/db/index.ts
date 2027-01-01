import postgres, { type Sql } from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import * as schema from "./schema.ts";

export type PitchTradeDb = PostgresJsDatabase<typeof schema>;

interface GlobalDbRegistry {
  __pitchTradeSql?: Sql;
  __pitchTradeDb?: PitchTradeDb;
  __pitchTradeDbUrl?: string;
}

const globalRegistry = globalThis as typeof globalThis & GlobalDbRegistry;

/**
 * Check whether a PostgreSQL connection string is configured via `DATABASE_URL`.
 * Returns `false` in unconfigured local/test environments so repositories safely fall back to memory.
 */
export function isDatabaseConfigured(
  rawUrl: string | undefined = process.env.DATABASE_URL
): boolean {
  const clean = (rawUrl ?? "").trim();
  if (!clean) return false;
  return /^postgres(?:ql)?:\/\/.+/i.test(clean);
}

const DB_POOL_CONFIG_KEY = "pgbouncer-v3";

/**
 * Return a singleton Drizzle + postgres.js client safe for Next.js HMR and serverless runtimes.
 * Uses `prepare: false` and `fetch_types: false` for full compatibility with Supabase Transaction Pooler (port 6543 / PgBouncer).
 * Returns `null` without opening a socket or throwing when `DATABASE_URL` is unset.
 */
export function getDb(
  rawUrl: string | undefined = process.env.DATABASE_URL
): PitchTradeDb | null {
  if (!isDatabaseConfigured(rawUrl)) {
    return null;
  }

  const connectionString = (rawUrl ?? "").trim();
  const registryKey = `${DB_POOL_CONFIG_KEY}:${connectionString}`;
  if (
    globalRegistry.__pitchTradeDb &&
    globalRegistry.__pitchTradeDbUrl === registryKey
  ) {
    return globalRegistry.__pitchTradeDb;
  }

  if (globalRegistry.__pitchTradeSql) {
    void globalRegistry.__pitchTradeSql.end({ timeout: 1 }).catch(() => {});
  }

  const sql = postgres(connectionString, {
    // Required for Supabase Transaction Pooler (PgBouncer port 6543):
    // `prepare: false` disables named prepared statements, and `fetch_types: false`
    // avoids startup pg_type handshake deadlocks under concurrent pooled queries.
    // `max_pipeline: 1` lets a query wait for a free connection. Supavisor before 2.10 never
    // answers a second query sent on a busy one, and with it every later query would hang.
    prepare: false,
    fetch_types: false,
    max_pipeline: 1,
    max: process.env.NODE_ENV === "production" ? 10 : 5,
    idle_timeout: 20,
    connect_timeout: 10,
  });

  const db = drizzle(sql, { schema });
  globalRegistry.__pitchTradeSql = sql;
  globalRegistry.__pitchTradeDb = db;
  globalRegistry.__pitchTradeDbUrl = registryKey;

  return db;
}
