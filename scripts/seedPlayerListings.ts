/**
 * Pre-launch reset: clear every account's trades and seed `player_listings`
 * from the fixtures already stored in `fixtures_cache`, under the listing
 * rules in `src/lib/playerListing.ts`.
 *
 * Usage (needs `DATABASE_URL` or `DIRECT_URL` in `.env.local`, and the
 * `player_listings` table from `npm run db:push`):
 *   node --experimental-strip-types scripts/seedPlayerListings.ts              # dry run: counts only
 *   node --experimental-strip-types scripts/seedPlayerListings.ts --confirm-reset
 *
 * `--confirm-reset` deletes all holdings, ledger entries, and listings, and
 * resets every default wallet to the seed cash. League wallet balances and squad
 * posts are kept.
 */
import fs from "node:fs";
import { count, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../src/db/schema.ts";
import { INITIAL_SEED_CASH } from "../src/lib/repositories/ledgerRepository.ts";
import {
  applyPlayerListings,
  PostgresPlayerListingRepository,
} from "../src/lib/repositories/playerListingRepository.ts";
import { isInternationalListingMatch } from "../src/lib/playerListing.ts";
import type { Match } from "../src/types/index.ts";

for (const file of [".env.local", ".env"]) {
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

const connectionString = (
  process.env.DIRECT_URL ??
  process.env.DATABASE_URL ??
  ""
).trim();
if (!connectionString) {
  console.error("DATABASE_URL / DIRECT_URL is not set.");
  process.exit(1);
}

const confirmed = process.argv.includes("--confirm-reset");
const sql = postgres(connectionString, { prepare: false, max_pipeline: 1, max: 1 });
const db = drizzle(sql, { schema });

function collectCachedMatches(
  rows: readonly (typeof schema.fixturesCache.$inferSelect)[]
): Match[] {
  const byId = new Map<string, Match>();
  for (const row of rows) {
    const items = Array.isArray(row.payload) ? row.payload : [row.payload];
    for (const m of items) {
      if (!m?.id) continue;
      // Fixture details carry fuller lineups than date lists; keep the richer copy.
      const prev = byId.get(m.id);
      const size = (x: Match) =>
        (x.homeTeam?.lineup?.length ?? 0) + (x.awayTeam?.lineup?.length ?? 0);
      if (!prev || size(m) > size(prev)) byId.set(m.id, m);
    }
  }
  // Club fixtures first, so players also seen there are not listed provisionally.
  return Array.from(byId.values()).sort(
    (a, b) =>
      Number(isInternationalListingMatch(a)) -
      Number(isInternationalListingMatch(b))
  );
}

async function main(): Promise<void> {
  const [users] = await db.select({ n: count() }).from(schema.users);
  const [holdingRows] = await db.select({ n: count() }).from(schema.holdings);
  const [entryRows] = await db.select({ n: count() }).from(schema.ledgerEntries);
  const cacheRows = await db.select().from(schema.fixturesCache);
  const matches = collectCachedMatches(cacheRows);

  console.log(
    `users=${users.n} holdings=${holdingRows.n} ledger_entries=${entryRows.n} cached_matches=${matches.length}`
  );
  if (!confirmed) {
    console.log("Dry run. Re-run with --confirm-reset to reset accounts and seed listings.");
    return;
  }

  await db.transaction(async (tx) => {
    await tx.delete(schema.holdings);
    await tx.delete(schema.ledgerEntries);
    await tx.delete(schema.playerListings);
    await tx
      .update(schema.wallets)
      .set({ cashBalance: INITIAL_SEED_CASH })
      .where(eq(schema.wallets.type, "default"));
  });

  await applyPlayerListings(matches, new PostgresPlayerListingRepository(db));

  const [listed] = await db.select({ n: count() }).from(schema.playerListings);
  const [provisional] = await db
    .select({ n: count() })
    .from(schema.playerListings)
    .where(eq(schema.playerListings.isProvisional, true));
  console.log(
    `Reset done. player_listings=${listed.n} (provisional=${provisional.n})`
  );
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => sql.end({ timeout: 5 }));
