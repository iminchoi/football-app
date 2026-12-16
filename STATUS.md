## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (8 tables, `ledger_entries.idempotency_key` + unique index live, `player_listings` live), Supabase Auth SSR enforcement, P2 store domain slices, canonical club/national-team colors, and single light theme (`--pt-*` tokens) remain intact.
- Position labels have one source (`src/lib/positionLabel.ts`): standard English codes with position-line color badges on dense surfaces, natural Korean labels in headers, detail views, and tooltips.
- Player detail modal shows only real data: club, shirt number, primary position, national team (when known), and API-Football per-match stats; height and age show "정보 없음". Contract, preferred foot, secondary positions, radar, season summary, and career are removed until a data source exists.
- Formation view: PRE (before kickoff) cards, dock, lineup list, bench, and order sheet show a neutral "기준가" state instead of 0.00% and match rating; mobile (< sm) pitch cards use a 3-row compact layout so the whole XI fits one 375px screen.
- Home first-load JS is 309 kB (`next build`); recharts, lightweight-charts, and the player detail modal load in separate chunks on demand. The home page (`src/app/page.tsx`, rendered per request) loads today's KST list on the server, streams a read-only preview of the matches tab (`src/components/HomePreview.tsx`) that `HomeClient` shows until it mounts, and seeds the client store, so first load sends no `/api/matches` request. That server load accepts an API-Football list expired up to 1 hour (stale-while-revalidate, refreshed via `after`), and the client then requests the fresh list.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (162/162 across 22 files).
- Live-API player base prices are stored once in `player_listings` (rules: `src/lib/playerListing.ts`); transfers, national-team matches, and birthdays never change them. Prestige bonus (+1200) only for exact `pl-2021` / `cl` (demo `epl` / `ucl`).

## Recent Changes
- `src/components/PlayerDetailModal.tsx`: Removed hash-seeded profile generation, the name-to-nationality table, and the radar/season/career sections (and its recharts import); bio grid shows height, shirt number, age, national team with "정보 없음" for missing values (the `기타` roster placeholder counts as missing).
- `src/data/dummyData.ts`: Removed `PLAYER_DETAILED_PROFILES`, `PlayerDetailedProfile`, and `CareerSeasonRow`.
- `src/components/TradeBottomSheet.tsx`: Removed seeded demo stat rows (`buildFotMobStats`) and gauge helpers; players without API-Football stats get the empty-state message.
- `TradeBottomSheet.tsx`, `RightTradeDockPanel.tsx`, `matches/FormationPitchModal.tsx`: Detail button label is now "선수 상세 프로필 보기".

## Known Issues & Next Steps
- Player profiles: API-Football free plan blocks `/players?season=2026` (seasons 2022-2024 only), so season summary, career, and radar need a paid plan; `/players/profiles` works on the free key (height, birth date, nationality) but is not wired yet. Radar rules: `docs/RADAR_PERCENTILE_RULES.md` (pending). Fixtures cached before the pass fix keep counts clamped at 100 and no `goalsConceded`. Demo mode (empty API keys) not re-verified in the browser after the modal cleanup.
- Stored listings: 2,060 final, 126 provisional (national-team only) as of 2026-12-15. API-Football lineups carry no age, so those listings never get the wonderkid rule. A club player first listed from a CL fixture keeps the CL bonus (intended premium).
- Unmapped API leagues (`af-league-*`, e.g. 233 Egypt "Premier League") get the neutral +400; the UI shows their provider `leagueName` + `leagueCountry`, never the raw id.
- `player_listings` was created with the SQL `drizzle-kit push` printed (`strict: true` needs a TTY); `drizzle-kit push` now reports no changes.
- Load time: the preview cannot be clicked; buttons work only after `HomeClient` mounts (~1.0s on a 4x-throttled mobile CPU), and the header's login/asset area appears then. Preview body heights are tuned to the demo fixtures (off by up to ~70px between breakpoints, below the fold). `syncPlayersFromMatches` name matching blocks the main thread ~0.5s on a 4x-throttled mobile CPU. `/api/matches` (refresh button, live polling) and a home load with no cache entry younger than 1 hour past expiry still wait 1-3s for API-Football; the stale-seed path was verified only by unit tests (every fixture on the test day was FT, so the cache never expired).
- API-Football free plan (100 calls/day) cannot sustain live refresh: each upstream refresh of a live date costs at least one call per `LIVE_FIXTURES` TTL (35s). Upgrade the plan or lengthen that TTL for longer live coverage.
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
