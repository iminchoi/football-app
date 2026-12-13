## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, `ledger_entries.idempotency_key` + unique index live), Supabase Auth SSR enforcement, P2 store domain slices, canonical club/national-team colors, and single light theme (`--pt-*` tokens) remain intact.
- Position labels have one source (`src/lib/positionLabel.ts`): standard English codes with position-line color badges on dense surfaces, natural Korean labels in headers, detail views, and tooltips.
- Player detail modal follows the light theme.
- Formation view: PRE (before kickoff) cards, dock, lineup list, bench, and order sheet show a neutral "기준가" state instead of 0.00% and match rating; mobile (< sm) pitch cards use a 3-row compact layout so the whole XI fits one 375px screen.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (132/132 across 21 files); browser verification at 375x812 and 1440x900 (demo data) passed with 0 console errors.

## Recent Changes
- `src/lib/positionLabel.ts`, `tests/positionLabel.test.ts`, all position call sites: `getPositionCode` (standard codes, side variants collapsed) and `getPositionFullLabel` replace the Korean short/full helpers; `getPositionLineBadgeClass` adds GK/DF/MF/FW badge colors.
- `tailwind.config.js`: `src/lib/**` added to `content` so class strings defined in shared helpers are generated.
- `src/components/matches/FormationPitchModal.tsx`: Line-color code badges on cards, bench, and starting-XI list; muted `P` unit; amber S/A tier in PRE; PRE hides the price legend and folds "예상 선발" into the hint row; bench/list order buttons outlined except on the selected row.
- `src/components/market/MatchTimelineChart.tsx`: PRE sub-toggle removed (last match opens from the kickoff placeholder, "← 오늘 경기로" returns); placeholder button hidden when no last match exists.
- `src/components/RightTradeDockPanel.tsx`: Match rating hidden before kickoff.
- `src/lib/playerDisplayName.ts`, `tests/playerDisplayName.test.ts`: Pitch labels keep family-name-first Korean surnames ("Jeong Woo-Yeong" -> "Jeong") and initial-led compound surnames ("E. Latte Lath" -> "Latte Lath").
- `agents.md`: Position label and badge color rule.

## Known Issues & Next Steps
- Internal identifiers/comments in `TradeBottomSheet.tsx` still reference a third-party brand (`buildFotMobStats`, `FotMobStatBarItem`); not user-visible.
- `PlayerDetailModal` career table uses hardcoded club colors in its demo history data instead of `src/lib/teamColors.ts`.
- Players registered in two fixtures (e.g. club + national team) can show the other fixture's LIVE mini chart inside a PRE formation dock (`player.matchId` drives `MatchTimelineChart`).
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
