## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables), Supabase Auth SSR, and API-Football v3 live fixture caching are active and verified end-to-end.
- Resolved Supabase PgBouncer Transaction Pooler (`port 6543`) query deadlock (`fetch_types: false`), switched fixture detail DB lookups to single `inArray` batch queries, and coalesced concurrent date/auth requests.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (104/104 across 17 suites); live browser load & reload verified with 0 console errors.

## Recent Changes
- `src/db/index.ts`: Added `fetch_types: false`, increased pool `max` (`5` dev / `10` prod), and added config-keyed HMR pool refresh to prevent PgBouncer startup handshake deadlocks.
- `src/lib/repositories/fixtureCacheRepository.ts`, `src/lib/providers/ApiFootballProvider.ts`: Added batched `getFixtureDetails` (`inArray`), singleton Postgres repository reuse per `db`, and per-date in-flight request coalescing.
- `src/store/useTradeStore.ts`: Added in-flight promise deduplication for `syncAuthSessionFromServer` to prevent duplicate `/api/auth/me` and `/api/portfolio` bursts during login and reload.

## Known Issues & Next Steps
- Complete manual email signup/login + admin `app_metadata.role` check in live Supabase Auth, then verify order execution & post-reload DB persistence.
- Add server-side authoritative price/status verification for `POST /api/orders`, runtime schema validation for API routes, and split `src/store/useTradeStore.ts` into domain slices.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
