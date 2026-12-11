## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables) and Supabase Auth SSR session enforcement remain intact.
- Resolved all 7 Major and 4 targeted Minor QA findings on the A+E+G formation redesign and unified light brand chrome (canonical `selectPlayer` ID/context sync, mobile `TradeBottomSheet` + recent-player tracking, header width budget & viewport-anchored mobile ADMIN dropdown, exclusive global/inline docking, 4~5-back mobile anti-clipping, light tokens in `MatchTimelineChart`/`MatchEventTimeline`/`RightTradeDockPanel`, Tailwind v3.4 valid utilities, `resolvePlayerQuote` SSOT in pitch cards, `tabular-nums`, full-width `BottomTabBar`).
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (104/104 across 17 suites).

## Recent Changes
- `src/components/matches/FormationPitchModal.tsx`, `src/components/matches/MatchAccordionCard.tsx`, `src/components/matches/MatchesTabView.tsx`, `src/app/page.tsx`: Separated lineup display ID vs canonical store ID, resynced `selectPlayer(liveSelectedPlayer, matchCtx)` right before `submitOrder`, restored mobile `TradeBottomSheet` & desktop `recentPlayerIds` tracking, auto-closed global `RightTradeDockPanel` when inline pitch opens, added 4~5-back mobile wrap/stack layout, switched `PitchPlayerNode` to `resolvePlayerQuote(player, matchStatus)`, and updated mini calendar + guide banner wrap.
- `src/components/TopAssetHeader.tsx`, `src/components/AdminPanel.tsx`, `src/components/BottomTabBar.tsx`, `src/components/RightQuickRail.tsx`, `src/components/RightTradeDockPanel.tsx`, `src/components/market/MatchTimelineChart.tsx`, `src/components/MatchEventTimeline.tsx`: Budgeted header widths across `375px`~`1440px`, viewport-anchored mobile ADMIN dropdown, unified light tokens/CTAs/tooltips, replaced Tailwind v4-only classes with v3.4 equivalents, added `tabular-nums`, and widened `BottomTabBar` to full viewport width.

## Known Issues & Next Steps
- Unify remaining tabs/modals (`TradeBottomSheet`, `PlayerDetailModal`, `FullScreenCandleChartModal`, `MarketChartTabView`, `PortfolioTabView`, `SquadFeedTabView`, `SquadPlayerPickerModal`) to `getPositionKoreanLabel()` and unified light brand tokens.
- Add server-side authoritative price/status verification for `POST /api/orders`, runtime schema validation for API routes, and split `src/store/useTradeStore.ts` into domain slices.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
