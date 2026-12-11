## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables) and Supabase Auth SSR session enforcement remain intact.
- Split `src/store/useTradeStore.ts` (~4,134 lines) into 4 domain slices (`auth`, `market`, `portfolio`, `squad`) + shared helpers and root composer while preserving all public exports and `fotmob-pitchtrade-storage-v4` persistence behavior.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (114/114).

## Recent Changes
- `src/store/slices/{types,authHelpers,marketHelpers,authSlice,marketSlice,portfolioSlice,squadSlice,composeTradeStore}.ts`: Extracted strict TypeScript slice types, acyclic shared auth/market helpers, 4 domain slices with closure-isolated in-flight promises, and reusable store composer (`resetAll`, `partialize`, `merge`).
- `src/store/useTradeStore.ts`: Reduced to a 68-line composer and compatibility barrel re-exporting all existing helpers, types, and `useTradeStore` without modifying caller components.
- `tests/tradeStoreSlices.test.ts`: Added 6 slice and composed-store integration tests covering auth isolation, `selectPlayer` canonical ID & context sync, `syncPlayersFromMatches`/`tickMarket`, `buyPlayer`/`sellPlayer`/`409 PRICE_MISMATCH` quote sync, squad feed lifecycle, `resetAll`, and `persist` merge.

## Known Issues & Next Steps
- Verify unified light UI and live order submission flows in a browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
