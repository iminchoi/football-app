## Current State
- Real matches use live pricing v3 (`src/lib/matchMarket.ts`, limit ±30%, backtest passed in `docs/PRICING_BACKTEST.md` & `docs/PRICING_BACKTEST_EXTRA.md`); demo matches keep the frozen v2.5 engine. API-Football Pro plan active (7,500 calls/day, 300/min); remaining daily quota is shared via `api_provider_quotas`.
- Supabase PostgreSQL + Drizzle ORM (`src/db/schema.ts`, 21 tables, all RLS-enabled, 0 `anon`/`authenticated` table or sequence grants; League Wallets L1–L3, Season Radar R1–R2 with all 8 leagues of 2026/27 loaded: 4,767 players, 1,336 finished fixtures with lineups/records, `player_listings`, `player_profiles`, `user_follows`, `notification_logs`, `push_subscriptions`, `fixture_pricing_inputs`, `api_provider_quotas`).
- Production hardening active: Supabase Auth SSR fail-closed guard (`503 AUTH_NOT_CONFIGURED`), `next.config.mjs` security headers + `/sw.js` `no-store`, `Cache-Control: no-store` on private/dynamic GET APIs, static Korean 500 messages, cron routes called by Supabase Cron (`scripts/supabaseCron.sql`, `docs/DEPLOYMENT.md` §3; no `vercel.json` on the Hobby plan), single light theme (`--pt-*`), `ModalPortal`, `positionLabel.ts`, `teamCode.ts`.
- Home first-load JS is 351 kB (`next build`); `src/app/page.tsx` loads today's KST fixtures on the server (1h SWR via `after`) and seeds the client store (`pollTodayMatches` every 20s while visible).
- Verification: `npx tsc --noEmit --incremental false` passes (0 errors); `npm run lint` passes (0 errors, 3 `@next/next/no-img-element` warnings); `node --experimental-strip-types --test tests/*.test.ts` passes (1285/1285 across 73 files); `npm run build` passes.

## Recent Changes
- `scripts/supabaseCron.sql` (new), `docs/DEPLOYMENT.md`: the two scheduled jobs run from Supabase Cron.
- `FormationPitchModal.tsx` (`교체명단`): the name has its own line and badges wrap below it; the number of columns follows the width of the list, not of the screen.
- `orderAvailability.ts` (`resolveOrderEntry`): list buttons of the bench and the starting XI show `주문`, `매도만`, `마감`, or `대기` from the same rule as the order form, and the form opens on the side that can trade.
- `MarketChartTabView.tsx`: on phones the position code moves to the club line; with the trade dock open, the sparkline and rating are hidden from `lg` to `xl`.
- `RightQuickRail.tsx`: below `xl` the drawer covers the content instead of narrowing it.

## Known Issues & Next Steps
- The jobs of `scripts/supabaseCron.sql` are not confirmed in production: check `net._http_response` for 200 (block 3). One call of `/api/cron/kickoff-notifications` did work: the ended public league `test` was finalized at 2027-01-02 06:51 UTC, so it can be deleted.
- API answers take 0.9 to 2.0s in production: functions run in `iad1`. Move them to the region of the database after checking it.
- `시세/차트`: the league filter has no Championship, and `평점 1위` / `거래량 1위` can name the runner-up, because players shown in an earlier slot are skipped.
- Not verified: a pending league with the real API, stored kickoff rates in live play, several instances on Vercel Pro, a real phone.
- `measureLiveDay.ts` reports an interrupted match, or one without price data, as not shown: the screen blocks the order and the server answers `503 QUOTE_STALE`.
- `npm audit --omit=dev` still lists the `postcss` bundled in `next`; the fix needs Next 16.
- **Other known limits**: a match that API-Football never completes keeps its ended league waiting; a match that moved to a later date while its score was not settled can stay unsettled in the old date list; a fixture whose lineups come out after kickoff keeps neutral rates; the P3 to P5 changes are not verified in a live match (P4 was checked in demo mode, extra time and final prices with store values set by hand); API-Football `/players` can double-count transferred players on season radar cards (v3 pricing uses fixture records); `normalizeApiFootballEvents` clamps `-5` cards to 1' and inverts own goals in `teamEvents` (display only); rankings at league end use an explicit clock (ahead-of-clock live goals excluded); season card league hint uses today's `store.matches` only; dev admin header clips `마이 포트폴리오` at 1024/1280px; v2.5 demo engine uses position-level `E` only.
