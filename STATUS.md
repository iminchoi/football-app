## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables), Supabase Auth SSR enforcement, and P2 store domain slices remain intact.
- Resolved all 7 browser QA findings (4 Major, 3 Minor): eliminated `MatchTimelineChart` bottom clipping & Recharts `width(0)/height(0)` console warnings (0 errors, 0 Recharts warnings), bound event-backed match events to cross-match roster players (`p-odegaard`/`p-rice` on `m-new-ars`) and clamped `tickMarket` clock wrap to `maxEventMinute`, fixed mobile `TradeBottomSheet` unauthenticated `9,999주` / price wrap / light tokens / button label, prevented `375px` date bar & team tab wrapping, split mobile vs desktop pitch guidance, deferred 4-back horizontal row to `xl`, and unified `#00A878` leftovers to `#00985F`/`#007A4D`.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (118/118); verified live in Orca browser (`1440px`, `1024px`, `375px`).

## Recent Changes
- `src/components/market/MatchTimelineChart.tsx`, `src/components/PlayerDetailModal.tsx`, `src/app/page.tsx`: Changed chart wrapper to `flex-col` + `h-[216px]`, gated `ResponsiveContainer` behind visible container measurement (`minWidth={0} minHeight={180}`), and mutually mounted desktop `RightTradeDockPanel` vs mobile `TradeBottomSheet`.
- `src/store/slices/{syncMatchPlayers,marketSlice}.ts`, `tests/tradeStoreSlices.test.ts`: Included matched roster players in `match.events` binding, rebound active LIVE event-backed club matches, clamped `tickMarket` wrap floor to `max(46, maxEventMin)`, and added regression coverage.
- `src/components/{TradeBottomSheet,MatchEventTimeline,PlayerAvatar}.tsx`, `src/components/matches/{MatchesTabView,FormationPitchModal}.tsx`: Set unauthenticated `affordableQty = 0` (`로그인 필요`), added `whitespace-nowrap` to price/date/formation labels, unified light tokens (`12px+`, `tabular-nums`, `#00985F`/`#007A4D`), split mobile pitch guidance, and moved card bottom row split to `xl:flex-row`.

## Known Issues & Next Steps
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
