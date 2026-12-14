## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, `ledger_entries.idempotency_key` + unique index live), Supabase Auth SSR enforcement, P2 store domain slices, canonical club/national-team colors, and single light theme (`--pt-*` tokens) remain intact.
- Position labels have one source (`src/lib/positionLabel.ts`): standard English codes with position-line color badges on dense surfaces, natural Korean labels in headers, detail views, and tooltips.
- Player detail modal follows the light theme.
- Formation view: PRE (before kickoff) cards, dock, lineup list, bench, and order sheet show a neutral "기준가" state instead of 0.00% and match rating; mobile (< sm) pitch cards use a 3-row compact layout so the whole XI fits one 375px screen.
- Home first-load JS is 308 kB (`next build`); recharts, lightweight-charts, and the player detail modal load in separate chunks on demand. First load sends one `/api/matches?date=<today>` request.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (141/141 across 21 files); headless Chrome checks at 375x812 and 1440x900 (demo production build) open the timeline chart, candle modal, and detail modal with no console errors except the missing `favicon.ico` (404).

## Recent Changes
- `src/store/slices/marketSlice.ts`, `src/store/slices/types.ts`: `fetchTodayMatches` resolves to `TodayMatchesFetchResult` (`source`, `message`, `matches`) so concurrent callers share one request.
- `src/components/matches/MatchesTabView.tsx`: Today's list reuses `fetchTodayMatches` instead of its own request and player sync; other dates keep their own request.
- `src/components/market/LazyCharts.tsx` (new): Lazy wrappers for `MatchTimelineChart` (height-reserving placeholder), `FullScreenCandleChartModal`, and `PlayerDetailModal` (load on first open, then stay mounted). Used by `RightTradeDockPanel.tsx`, `TradeBottomSheet.tsx`, `FormationPitchModal.tsx`.
- `tests/tradeStoreSlices.test.ts`: Shared in-flight today request test.

## Known Issues & Next Steps
- Load time: the page renders only after hydration (`mounted` gate in `src/app/page.tsx`) and then fetches matches; server-rendering the initial match list is the next largest gain. `syncPlayersFromMatches` name matching blocks the main thread ~0.5s on a 4x-throttled mobile CPU. `/api/matches` waits 1-3s on an API-Football cache miss (no stale-while-revalidate).
- API-Football free plan (100 calls/day) cannot sustain live refresh: each upstream refresh of a live date costs at least one call per `LIVE_FIXTURES` TTL (35s). Upgrade the plan or lengthen that TTL for longer live coverage.
- Internal identifiers/comments in `TradeBottomSheet.tsx` still reference a third-party brand (`buildFotMobStats`, `FotMobStatBarItem`); not user-visible.
- `PlayerDetailModal` career table uses hardcoded club colors in its demo history data instead of `src/lib/teamColors.ts`.
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
