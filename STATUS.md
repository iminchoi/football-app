## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables) and Supabase Auth SSR session enforcement remain untouched and intact.
- Common UI contrast/typography upgraded to unified light brand tokens (`#F6F8F7`, `#FFFFFF`, `#EFF4F2`, `#D5DDE5`, `#0F172A`, `#475569`, `#00985F`, `#E11D48`), Admin tools docked into the header `ADMIN` badge dropdown, match list upgraded to a 2-column widescreen grid, and formation screen redesigned with the A+E+G combination.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (104/104 across 17 suites).

## Recent Changes
- `src/lib/positionLabel.ts`: Added Korean tactical position label mapping (`getPositionKoreanLabel`) and unified light heatmap color helpers (`getPriceHeatmapStyles`).
- `src/app/globals.css`, `src/app/layout.tsx`, `src/app/page.tsx`, `src/components/TopAssetHeader.tsx`, `src/components/AdminPanel.tsx`, `src/components/RightQuickRail.tsx`, `src/components/BottomTabBar.tsx`, `src/components/RightTradeDockPanel.tsx`: Applied unified light brand tokens, increased text contrast/scale, and moved Admin debug tools from floating bottom-center into the header `ADMIN` dropdown.
- `src/components/matches/MatchesTabView.tsx`, `src/components/matches/MatchAccordionCard.tsx`, `src/components/matches/FormationPitchModal.tsx`: Added 2-column widescreen match grid (full-width span when expanded) and redesigned formation view with 2-column A+E split, Sample G two-tone heatmap player cards (Korean positions + non-overlapping meta row), and tabbed right dock (`선택 선수 주문` | `선발 11명 시세`).

## Known Issues & Next Steps
- Verify the redesigned UI visually in a running browser session (`localhost:3000`) across desktop (1440px+) and mobile viewports.
- Add server-side authoritative price/status verification for `POST /api/orders`, runtime schema validation for API routes, and split `src/store/useTradeStore.ts` into domain slices.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
