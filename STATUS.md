## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, `ledger_entries.idempotency_key` + unique index live), Supabase Auth SSR enforcement, P2 store domain slices, canonical club/national-team colors, and single light theme (`--pt-*` tokens) remain intact.
- Position labels have one source (`src/lib/positionLabel.ts`): standard English codes with position-line color badges on dense surfaces, natural Korean labels in headers, detail views, and tooltips.
- Player detail modal follows the light theme.
- Formation view: PRE (before kickoff) cards, dock, lineup list, bench, and order sheet show a neutral "기준가" state instead of 0.00% and match rating; mobile (< sm) pitch cards use a 3-row compact layout so the whole XI fits one 375px screen.
- Home first-load JS is 308 kB (`next build`); recharts, lightweight-charts, and the player detail modal load in separate chunks on demand. The home page (`src/app/page.tsx`, rendered per request) loads today's KST list on the server and seeds the client store, so first load sends no `/api/matches` request.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (142/142 across 21 files); headless Chrome checks at 375x812 and 1440x900 (demo production build) open the timeline chart, candle modal, and detail modal with no console errors except the missing `favicon.ico` (404).

## Recent Changes
- `src/lib/matches/loadMatchesForDate.ts` (new): Date match-list loading (API-Football → football-data.org → demo) moved out of `src/app/api/matches/route.ts`, which now only validates input, serves single-fixture detail, and delegates.
- `src/app/page.tsx`: Server page; streams `HomeLoadingScreen` (new) and passes today's KST list to `src/components/HomeClient.tsx` (former client page).
- `src/store/slices/marketSlice.ts`, `types.ts`: `seedTodayMatches` (ignored when the device's local date differs from the KST date) and `fetchTodayMatches({ reuseWithinMs })`.
- `src/components/matches/MatchesTabView.tsx`: Reuses a today list committed within 60s; the refresh button always requests.
- `tests/tradeStoreSlices.test.ts`: Seed and reuse test.

## Known Issues & Next Steps
- Load time: the screen still renders only after hydration (`mounted` gate in `src/components/HomeClient.tsx`); a server-rendered read-only match list in place of the loading screen is the planned next step. `syncPlayersFromMatches` name matching blocks the main thread ~0.5s on a 4x-throttled mobile CPU. `/api/matches` waits 1-3s on an API-Football cache miss (no stale-while-revalidate).
- API-Football free plan (100 calls/day) cannot sustain live refresh: each upstream refresh of a live date costs at least one call per `LIVE_FIXTURES` TTL (35s). Upgrade the plan or lengthen that TTL for longer live coverage.
- Internal identifiers/comments in `TradeBottomSheet.tsx` still reference a third-party brand (`buildFotMobStats`, `FotMobStatBarItem`); not user-visible.
- `PlayerDetailModal` career table uses hardcoded club colors in its demo history data instead of `src/lib/teamColors.ts`.
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
