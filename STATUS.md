## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, `ledger_entries.idempotency_key` + unique index live), Supabase Auth SSR enforcement, P2 store domain slices, canonical club/national-team colors, and single light theme (`--pt-*` tokens) remain intact.
- Position labels have one source (`src/lib/positionLabel.ts`): short labels on dense surfaces, full labels in headers, detail views, and tooltips.
- Player detail modal follows the light theme.
- Formation view: PRE (before kickoff) cards, dock, lineup list, bench, and order sheet show a neutral "기준가" state instead of 0.00% and match rating; mobile (< sm) pitch cards use a 3-row compact layout so the whole XI fits one 375px screen.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (130/130 across 21 files); browser verification at 375x812 and 1440x900 (demo data) passed with 0 console errors.

## Recent Changes
- `src/components/PlayerDetailModal.tsx`: Restyled to light tokens (white hero card, `#F6F8F7` stat tiles, `#D5DDE5` borders, brand-green radar and rating badges); mini pitch uses the light pitch gradient with secondary roles as dots plus a "부 포지션" caption; third-party brand label replaced with "선수 리포트".
- `src/app/layout.tsx`, `src/components/TradeBottomSheet.tsx`: Removed the third-party brand name from page metadata and the demo stats label ("데모 퍼포먼스 지표").

## Known Issues & Next Steps
- Internal identifiers/comments in `TradeBottomSheet.tsx` still reference a third-party brand (`buildFotMobStats`, `FotMobStatBarItem`); not user-visible.
- `PlayerDetailModal` career table uses hardcoded club colors in its demo history data instead of `src/lib/teamColors.ts`.
- Players registered in two fixtures (e.g. club + national team) can show the other fixture's LIVE mini chart inside a PRE formation dock (`player.matchId` drives `MatchTimelineChart`).
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
