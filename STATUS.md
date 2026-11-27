## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables) and Supabase Auth SSR session enforcement are live with offline fallbacks.
- Full `src/` dead-code cleanup and behavior-preserving efficiency pass completed across 45 files (-563 net lines) with zero changes to protected economic/provider/schema contracts.
- `npx tsc --noEmit --incremental false` passes (0 errors; 0 unused locals/params in `src/`); `node --experimental-strip-types --test tests/*.test.ts` passes (104/104 across all 17 test suites).

## Recent Changes
- `src/app/api/**`, `src/lib/supabase/server.ts`, `src/lib/auth/apiAuthService.ts`, `src/db/index.ts`, `src/lib/repositories/**`, `src/lib/providers/**`: Consolidated auth context & delete user-ID extraction, removed dead exports/cache metadata, switched `ensureUser` to read-before-insert, and parallelized fixture cache I/O.
- `src/data/dummyData.ts`, `src/lib/priceEngine.ts`, `src/lib/matchSync.ts`, `src/lib/marketListing.ts`, `src/lib/lineupBuilder.ts`, `src/lib/playerDisplayName.ts`, `src/lib/playerQuote.ts`, `src/store/useTradeStore.ts`: Removed unused dummy datasets/store fields, eliminated duplicate intraday bar builds, replaced repeated O(N) lookups with `Map`/`Set`, and added shared quote/persisted-price helpers.
- `src/components/**`, `src/app/page.tsx`: Removed dead legacy SVG chart code (`TradeBottomSheet`), unmounted closed modals/drawers to drop idle tick subscriptions, added `React.memo`/memoized lookup maps, and consolidated holding quote calculations.

## Known Issues & Next Steps
- Verify live Supabase Auth browser flow once `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` (or `PUBLISHABLE_KEY`) are configured in `.env.local`.
- Prioritize server-side authoritative price verification for `POST /api/orders`, runtime schema validation for API routes, `useTradeStore.ts` slice splitting, and `FULL_SOLD`/`FULLY_SOLD` enum unification.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
