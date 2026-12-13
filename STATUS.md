## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, `ledger_entries.idempotency_key` + unique index live), Supabase Auth SSR enforcement, P2 store domain slices, canonical club/national-team colors, and single light theme (`--pt-*` tokens) remain intact.
- Position labels have one source (`src/lib/positionLabel.ts`): short labels on dense surfaces, full labels in headers, detail views, and tooltips.
- Formation view: PRE (before kickoff) cards, dock, lineup list, bench, and order sheet show a neutral "기준가" state instead of 0.00% and match rating; mobile (< sm) pitch cards use a 3-row compact layout so the whole XI fits one 375px screen.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (130/130 across 21 files); browser verification at 375x812 and 1440x900 (demo data) passed with 0 console errors.

## Recent Changes
- `src/lib/positionLabel.ts`, `tests/positionLabel.test.ts`: Short/full label pairs per position code (`getPositionKoreanFullLabel` added), line fallback, relative type import so node tests can load it.
- `src/components/matches/FormationPitchModal.tsx`: PRE status bar/price emphasis on pitch cards; mobile compact card (jersey # in status bar, full-width name, price + event icons, holdings dot, one-decimal change from 10%); dock header opens `PlayerDetailModal`; PRE dock price pill, rating hidden, lineup sorted by base price; bench PRE pill.
- `src/components/RightTradeDockPanel.tsx`, `src/components/TradeBottomSheet.tsx`: Clickable player header opens `PlayerDetailModal`; full position label; bottom sheet PRE pill and hidden rating.
- `src/components/matches/MatchAccordionCard.tsx`: Key-player rows split name and badges onto two lines so badges no longer overlap the price on mobile.
- `src/components/{PlayerDetailModal,market/FullScreenCandleChartModal,squad/SquadPlayerPickerModal}.tsx`: Full position labels; squad picker search matches both label forms.
- `agents.md`: Single Korean commit-message rule, light-theme design section matching `globals.css` tokens, Korean user-facing text exception.

## Known Issues & Next Steps
- `PlayerDetailModal` still uses off-token styling (gray/blue gradient hero, striped mini pitch) and labels itself with a third-party brand name; restyle to light tokens.
- Players registered in two fixtures (e.g. club + national team) can show the other fixture's LIVE mini chart inside a PRE formation dock (`player.matchId` drives `MatchTimelineChart`).
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
