## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (8 tables, `ledger_entries.idempotency_key` + unique index live, `player_listings` live), Supabase Auth SSR enforcement, P2 store domain slices, canonical club/national-team colors, and single light theme (`--pt-*` tokens) remain intact.
- Position labels have one source (`src/lib/positionLabel.ts`): standard English codes with position-line color badges on dense surfaces, natural Korean labels in headers, detail views, and tooltips.
- Player detail modal follows the light theme.
- Formation view: PRE (before kickoff) cards, dock, lineup list, bench, and order sheet show a neutral "기준가" state instead of 0.00% and match rating; mobile (< sm) pitch cards use a 3-row compact layout so the whole XI fits one 375px screen.
- Home first-load JS is 309 kB (`next build`); recharts, lightweight-charts, and the player detail modal load in separate chunks on demand. The home page (`src/app/page.tsx`, rendered per request) loads today's KST list on the server, streams a read-only preview of the matches tab (`src/components/HomePreview.tsx`) that `HomeClient` shows until it mounts, and seeds the client store, so first load sends no `/api/matches` request. That server load accepts an API-Football list expired up to 1 hour (stale-while-revalidate, refreshed via `after`), and the client then requests the fresh list.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (162/162 across 22 files).
- Live-API player base prices are stored once in `player_listings` (rules: `src/lib/playerListing.ts`); transfers, national-team matches, and birthdays never change them. Prestige bonus (+1200) only for exact `pl-2021` / `cl` (demo `epl` / `ucl`).

## Recent Changes
- `src/lib/providers/ApiFootballProvider.ts`: Fixture `passes.accuracy` is parsed as the accurate-pass count (verified against 1,463 cached player rows; never above `passes.total`), rejecting values above `passesTotal`; `goals.conceded` is parsed into `goalsConceded`.
- `src/types/index.ts`, `src/lib/matches/loadMatchesForDate.ts`, `src/lib/lineupStatus.ts`, `src/store/slices/syncMatchPlayers.ts`: Added `goalsConceded` alongside `saves` and documented `passAccuracy` as a count.
- `src/lib/playerMatchStats.ts`: Rows carry only `label`/`valueText` (no derived gauge percent or grade); pass row shows `success/attempts (rate%)`; GK rows add `실점`.
- `src/components/TradeBottomSheet.tsx`: Gauge bars render only for demo metrics; real API rows show values only. `FormationPitchModal.tsx`: pass success rate is computed from count / attempts.
- `tests/apiFootballProvider.test.ts`, `tests/fixtureCacheRepository.test.ts`: Fixtures use real count format; added GK conceded and count-above-total regression coverage.

## Known Issues & Next Steps
- Player detail modal: height, age, nationality, contract, foot, secondary positions, radar, season summary, and career are still hash-seeded or hardcoded (`PLAYER_DETAILED_PROFILES`); next step removes them. API-Football free plan blocks `/players?season=2026` (seasons 2022-2024 only); `/players/profiles` works. Fixtures cached before the pass fix keep counts clamped at 100 and no `goalsConceded`.
- Stored listings: 2,060 final, 126 provisional (national-team only) as of 2026-12-15. API-Football lineups carry no age, so those listings never get the wonderkid rule. A club player first listed from a CL fixture keeps the CL bonus (intended premium).
- Unmapped API leagues (`af-league-*`, e.g. 233 Egypt "Premier League") get the neutral +400; the UI shows their provider `leagueName` + `leagueCountry`, never the raw id.
- `player_listings` was created with the SQL `drizzle-kit push` printed (`strict: true` needs a TTY); `drizzle-kit push` now reports no changes.
- Load time: the preview cannot be clicked; buttons work only after `HomeClient` mounts (~1.0s on a 4x-throttled mobile CPU), and the header's login/asset area appears then. Preview body heights are tuned to the demo fixtures (off by up to ~70px between breakpoints, below the fold). `syncPlayersFromMatches` name matching blocks the main thread ~0.5s on a 4x-throttled mobile CPU. `/api/matches` (refresh button, live polling) and a home load with no cache entry younger than 1 hour past expiry still wait 1-3s for API-Football; the stale-seed path was verified only by unit tests (every fixture on the test day was FT, so the cache never expired).
- API-Football free plan (100 calls/day) cannot sustain live refresh: each upstream refresh of a live date costs at least one call per `LIVE_FIXTURES` TTL (35s). Upgrade the plan or lengthen that TTL for longer live coverage.
- Internal identifiers/comments in `TradeBottomSheet.tsx` still reference a third-party brand (`buildFotMobStats`, `FotMobStatBarItem`); not user-visible.
- `PlayerDetailModal` career table uses hardcoded club colors in its demo history data instead of `src/lib/teamColors.ts`.
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
