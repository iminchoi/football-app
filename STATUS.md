## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, `ledger_entries.idempotency_key` + unique index live), Supabase Auth SSR enforcement, P2 store domain slices, balanced multi-viewport formation layout, and authentic club color clash-resolution remain intact.
- Implemented canonical club & national-team color master (`src/lib/teamColors.ts`) with perceptual clash detection, automatic away/third kit fallback, and light-kit contrast ink/border helpers across providers, API route, store sync, and match UI.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (126/126 across 20 files); live browser verification passed with 0 console errors.

## Recent Changes
- `src/lib/teamColors.ts`, `tests/teamColors.test.ts`: Added 100+ club & national-team primary/away/third color registry (PL, La Liga, Bundesliga, Serie A, Ligue 1, UCL, A-Match), redmean + HSL perceptual clash detector (`areTeamColorsClashing`), deterministic non-clashing fallback, and `isLightTeamColor` / `getTeamBadgeStyle` contrast helpers with 7 unit tests.
- `src/lib/providers/ApiFootballProvider.ts`, `src/app/api/matches/route.ts`, `src/lib/matchSync.ts`, `src/store/slices/syncMatchPlayers.ts`: Replaced modulo-10 ID hash colors with `resolveMatchTeamColors` / `resolveClubPrimaryColor` (also normalizing cached matches in `enrichMatchMetadata`).
- `src/components/PlayerAvatar.tsx`, `src/components/matches/{MatchAccordionCard,FormationPitchModal}.tsx`: Applied `resolveMatchTeamColors` and `getTeamBadgeStyle` to team dots, fallback crests, pitch jersey numbers, bench/dock avatars, and manager icons.

## Known Issues & Next Steps
- Remaining UI polish items awaiting user selection: position label standardization + PRE visual hierarchy, clickable player header opening `PlayerDetailModal`, and mobile formation node redesign (5 candidates prepared).
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
