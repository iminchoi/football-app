## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, `ledger_entries.idempotency_key` + unique index live), Supabase Auth SSR enforcement, P2 store domain slices, and unified light UI remain intact.
- Resolved Formation Pitch vs Right Order Dock layout imbalance across MacBook Air M1 13.3" (`1440x820`), Large Desktop (`1920x1000`), Small Laptop (`1024x768`), and Mobile (`390x844`) with 0 console errors and 0 horizontal overflow.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (119/119 across 19 files).

## Recent Changes
- `src/components/matches/MatchAccordionCard.tsx`: Switched card root from `overflow-hidden` to `overflow-clip` so descendant `position: sticky` works while preserving rounded clipping.
- `src/components/matches/FormationPitchModal.tsx`: Moved bench & managers inside the left column beneath the pitch (eliminating the empty vertical void), pinned compact player+price strip at top of `FormationDockPanel`, placed the instant order form ahead of the compact chart, locked dock to `lg:sticky lg:top-[132px] lg:max-h-[calc(100dvh-144px)]` with contained internal scroll, tuned `lg/xl/2xl` column ratios, and unmounted duplicate desktop dock below `1024px`.
- `src/components/market/MatchTimelineChart.tsx`: Added `compact` mode (`118px` PRE card without `45' HT` legend, `164px` LIVE/overall chart, empty event box & redundant footer hidden).
- `src/app/page.tsx`, `src/components/TopAssetHeader.tsx`: Expanded max container width to `2xl:max-w-[1600px]` for large monitors while keeping `1440px` alignment on 13.3" laptops.

## Known Issues & Next Steps
- Next UI polish items awaiting user go-ahead: team color master & clash-avoiding away kit rule, position label standardization + line color badges + PRE visual hierarchy, and clickable player header in trade panels opening `PlayerDetailModal`.
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
