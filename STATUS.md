## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables) and Supabase Auth SSR session enforcement remain intact.
- Completed all QA report items (7 Major + 5 Minor): unified light brand tokens (`#F6F8F7`, `#FFFFFF`, `#EFF4F2`, `#D5DDE5`, `#0F172A`, `#475569`, `#00985F`/`#007A4D`, `#E11D48`/`#BE123C`), Korean position labels (`getPositionKoreanLabel()`), `tabular-nums`, and valid Tailwind v3.4 utility classes across all tabs, modals, and charts.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (104/104).

## Recent Changes
- `src/components/TradeBottomSheet.tsx`, `src/components/PlayerDetailModal.tsx`, `src/components/market/FullScreenCandleChartModal.tsx`: Replaced standalone English position codes with `getPositionKoreanLabel()`, removed dark CTAs/badges (`bg-gray-900`, `bg-slate-900`, `bg-slate-800`) and legacy `#00A878`/`#F07868`, updated `py-0.2` to `py-0.5`, and unified chart/button tokens.
- `src/components/market/MarketChartTabView.tsx`, `src/components/portfolio/PortfolioTabView.tsx`, `src/components/squad/SquadFeedTabView.tsx`, `src/components/squad/SquadPlayerPickerModal.tsx`, `src/components/AuthModal.tsx`: Unified light pitch (`#E3F5EC`~`#EDF9F3` + `#9BD8BA` border) and brand tokens, converted position badges/filters to Korean labels, added `tabular-nums`, and replaced Tailwind v4 `shadow-xs` with `shadow-sm`.

## Known Issues & Next Steps
- Verify unified light UI across tabs/modals in a live browser session (desktop/tablet/mobile).
- Add server-side authoritative price/status verification for `POST /api/orders`, runtime schema validation for API routes, and split `src/store/useTradeStore.ts` into domain slices.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
