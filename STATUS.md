## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables) and Supabase Auth SSR session enforcement are live with offline fallbacks.
- Squad feed sale badge status enum is unified to `SquadSaleBadgeStatus` (`HOLDING` | `PARTIAL_SOLD` | `FULLY_SOLD`) across server repositories, shared types, store payloads, UI, and tests.
- `npx tsc --noEmit --incremental false` and `node --experimental-strip-types --test tests/*.test.ts` (104/104 across 17 suites) pass.

## Recent Changes
- `src/types/index.ts`, `src/lib/repositories/squadFeedRepository.ts`, `src/store/useTradeStore.ts`, `tests/squadFeedRepository.test.ts`: Unified `FULL_SOLD` to `FULLY_SOLD` (`SquadSaleBadgeStatus`) and aliased `ServerSaleBadgeStatus` to `SquadSaleBadgeStatus`.

## Known Issues & Next Steps
- Configure `API_FOOTBALL_KEY`, `DATABASE_URL`/`DIRECT_URL`, and `NEXT_PUBLIC_SUPABASE_URL`/`NEXT_PUBLIC_SUPABASE_ANON_KEY` in `.env.local` and verify live Supabase Auth + DB browser E2E flow.
- Add server-side authoritative price/status verification for `POST /api/orders`, runtime schema validation for API routes, and split `src/store/useTradeStore.ts` into domain slices.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
