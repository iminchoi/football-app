## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, `ledger_entries.idempotency_key` + unique index live), Supabase Auth SSR enforcement, P2 store domain slices, canonical club/national-team colors, and single light theme (`--pt-*` tokens) remain intact.
- Position labels have one source (`src/lib/positionLabel.ts`): standard English codes with position-line color badges on dense surfaces, natural Korean labels in headers, detail views, and tooltips.
- Player detail modal follows the light theme.
- Formation view: PRE (before kickoff) cards, dock, lineup list, bench, and order sheet show a neutral "기준가" state instead of 0.00% and match rating; mobile (< sm) pitch cards use a 3-row compact layout so the whole XI fits one 375px screen.
- Home first-load JS is 309 kB (`next build`); recharts, lightweight-charts, and the player detail modal load in separate chunks on demand. The home page (`src/app/page.tsx`, rendered per request) loads today's KST list on the server, streams a read-only preview of the matches tab (`src/components/HomePreview.tsx`) that `HomeClient` shows until it mounts, and seeds the client store, so first load sends no `/api/matches` request.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (142/142 across 21 files); headless Chrome checks at 375x812 and 1440x900 (demo production build, and the real-API dev server) show no console or hydration errors except the missing `favicon.ico` (404).

## Recent Changes
- `src/components/matches/MatchListParts.tsx` (new): Hook-free date bar, guide banner, status message, league header, and match card header shared by the preview and the interactive list (`MatchesTabView.tsx`, `MatchAccordionCard.tsx`).
- `src/components/HomePreview.tsx` (new): Server-drawn first screen; expanded default cards reserve the formation/key-player body height measured at 375-1440px.
- `src/components/HomeClient.tsx`, `src/app/page.tsx`: `preview` prop replaces the mount spinner (spinner remains when the server load fails).
- `src/store/slices/marketSlice.ts`, `types.ts`: `peekTodayMatches`; `MatchesTabView` starts from it, so the seeded list renders without a skeleton frame.
- `tests/tradeStoreSlices.test.ts`: `peekTodayMatches` assertions.

## Known Issues & Next Steps
- Load time: the preview cannot be clicked; buttons work only after `HomeClient` mounts (~1.0s on a 4x-throttled mobile CPU), and the header's login/asset area appears then. Preview body heights are tuned to the demo fixtures (off by up to ~70px between breakpoints, below the fold). `syncPlayersFromMatches` name matching blocks the main thread ~0.5s on a 4x-throttled mobile CPU. `/api/matches` waits 1-3s on an API-Football cache miss (no stale-while-revalidate).
- API-Football free plan (100 calls/day) cannot sustain live refresh: each upstream refresh of a live date costs at least one call per `LIVE_FIXTURES` TTL (35s). Upgrade the plan or lengthen that TTL for longer live coverage.
- Internal identifiers/comments in `TradeBottomSheet.tsx` still reference a third-party brand (`buildFotMobStats`, `FotMobStatBarItem`); not user-visible.
- `PlayerDetailModal` career table uses hardcoded club colors in its demo history data instead of `src/lib/teamColors.ts`.
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
