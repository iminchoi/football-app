## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, `ledger_entries.idempotency_key` + unique index live), Supabase Auth SSR enforcement, P2 store domain slices, canonical club/national-team colors, and single light theme (`--pt-*` tokens) remain intact.
- Position labels have one source (`src/lib/positionLabel.ts`): standard English codes with position-line color badges on dense surfaces, natural Korean labels in headers, detail views, and tooltips.
- Player detail modal follows the light theme.
- Formation view: PRE (before kickoff) cards, dock, lineup list, bench, and order sheet show a neutral "기준가" state instead of 0.00% and match rating; mobile (< sm) pitch cards use a 3-row compact layout so the whole XI fits one 375px screen.
- Home first-load JS is 309 kB (`next build`); recharts, lightweight-charts, and the player detail modal load in separate chunks on demand. The home page (`src/app/page.tsx`, rendered per request) loads today's KST list on the server, streams a read-only preview of the matches tab (`src/components/HomePreview.tsx`) that `HomeClient` shows until it mounts, and seeds the client store, so first load sends no `/api/matches` request. That server load accepts an API-Football list expired up to 1 hour (stale-while-revalidate, refreshed via `after`), and the client then requests the fresh list.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (145/145 across 21 files).

## Recent Changes
- `src/lib/matchSync.ts`: `resolveMatchClock(undefined, null)` now returns a non-live `UPCOMING` state (`isLive: false`, `chartLabel: "경기 예정 없음"`) instead of fabricating `LIVE 1H 45'`.
- `src/store/slices/marketSlice.ts`: `commitTodayMatches` prunes unpinned demo `LIVE` fixtures from `store.matches` (and clears stale `activeMatchContext`) when real API data (`API_FOOTBALL` / `FOOTBALL_DATA_API`) is committed.
- `src/components/market/MarketChartTabView.tsx`, `src/lib/marketListing.ts`, `src/components/RightTradeDockPanel.tsx`: Unmatched players resolve to `UPCOMING` (`기준가`, no stale demo stats in Spotlight) instead of defaulting to `LIVE`.
- `src/lib/orders/orderPriceVerifier.ts`: Checks `fixtureCache` before static demo fallback and allows unmatched `UPCOMING` orders on non-FT static players at `authoritativeBasePrice` while preserving FT locks.
- `tests/matchSync.test.ts`, `tests/tradeStoreSlices.test.ts`, `tests/apiValidationAndPriceVerification.test.ts`: Added regression coverage for non-live clock fallback, real-API demo pruning, and unmatched `UPCOMING` vs FT-locked order verification.

## Known Issues & Next Steps
- Load time: the preview cannot be clicked; buttons work only after `HomeClient` mounts (~1.0s on a 4x-throttled mobile CPU), and the header's login/asset area appears then. Preview body heights are tuned to the demo fixtures (off by up to ~70px between breakpoints, below the fold). `syncPlayersFromMatches` name matching blocks the main thread ~0.5s on a 4x-throttled mobile CPU. `/api/matches` (refresh button, live polling) and a home load with no cache entry younger than 1 hour past expiry still wait 1-3s for API-Football; the stale-seed path was verified only by unit tests (every fixture on the test day was FT, so the cache never expired).
- API-Football free plan (100 calls/day) cannot sustain live refresh: each upstream refresh of a live date costs at least one call per `LIVE_FIXTURES` TTL (35s). Upgrade the plan or lengthen that TTL for longer live coverage.
- Internal identifiers/comments in `TradeBottomSheet.tsx` still reference a third-party brand (`buildFotMobStats`, `FotMobStatBarItem`); not user-visible.
- `PlayerDetailModal` career table uses hardcoded club colors in its demo history data instead of `src/lib/teamColors.ts`.
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
