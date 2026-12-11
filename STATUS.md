## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables) and Supabase Auth SSR session enforcement remain intact.
- Completed P2 store slice split (`auth`, `market`, `portfolio`, `squad`) and resolved all 6 P2 QA findings (3 Major, 3 Minor): race-safe `submitOrder` user check & `latestState.realizedPnL` accumulation, `authEpoch` guard on `syncAuthSessionFromServer`, strict 9-key whitelist + runtime validation in `mergePersistedTradeStoreState`, single SSOT `src/lib/marketPricingSpec.ts` shared with `OrderPriceVerifier`, extracted `syncMatchPlayers` & `adminEventSimulator`, store-instance-scoped in-flight promises, and `resetAll` clearing `todayMatches`/`hasFetchedTodayMatches`.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (117/117).

## Recent Changes
- `src/lib/marketPricingSpec.ts`, `src/store/slices/marketHelpers.ts`, `src/lib/orders/orderPriceVerifier.ts`: Unified `computeAutoBasePrice` and `MATCH_EVENT_PRICING_SPEC` into a single SSOT module shared by client sync and server verification.
- `src/store/slices/{authSlice,portfolioSlice,composeTradeStore}.ts`: Added monotonic `authEpoch` and instance-scoped `inFlightAuthSyncPromise`, guarded `submitOrder` responses against stale user sessions & accumulated `latestState.realizedPnL`, replaced `...persisted` spread with a validated 9-key whitelist, and cleared `todayMatches`/`hasFetchedTodayMatches` in `resetAll`.
- `src/store/slices/{marketSlice,syncMatchPlayers,adminEventSimulator}.ts`, `tests/tradeStoreSlices.test.ts`: Extracted pure match-player sync and admin event simulation helpers (reducing `marketSlice.ts` to 692 lines), isolated `inFlightTodayMatchesPromise` per store instance, and added 3 QA regression test cases.

## Known Issues & Next Steps
- Verify unified light UI and live order submission flows in a browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
