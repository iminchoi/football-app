# Live Pricing v3, Extra Check and Phases 3 and 4 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status:** waiting for the owner's approval. No task has started.

**Goal:** Settle the one open fairness check, then collect the season data and the reliable match data that the v3 pricer needs, without changing any price formula in use.

**Architecture:** The extra check reuses the judging code on seasons nobody has priced. Phase 3 stores one compact record per finished fixture and turns the records into rates that are fixed before each match. Phase 4 keeps a separate, settled set of match facts beside today's `events`, writes it atomically, and makes the order verifier refuse old or unsettled data.

**Tech Stack:** TypeScript, `node:test`, Next.js, Drizzle, Supabase PostgreSQL, API-Football v3. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-28-live-pricing-v3-design.md`

## Global Constraints

- **No price formula changes.** `weights.ts`, `priceEngine.ts`, `orderGate.ts`, `marketTick.ts`, `utils/tier.ts`, and `matchPricingConfig.ts` stay as they are. No app code calls `createMatchPricer` or `priceMatchPlayer` before phase 5.
- `Match.events` keeps its content and order, because today's prices read it.
- Seasons 2024 and 2025 are never judged again, and `docs/PRICING_BACKTEST.md` is never edited.
- The owner confirms before Task 11 runs and before Task 16 changes the Supabase database.
- Demo fixtures without API data keep working without `DATABASE_URL` and without API keys.
- Imports inside `src/lib`, `scripts`, and `tests` are relative with a `.ts` extension. No `any`, no `@ts-ignore`, no `eslint-disable`.
- Repository text is English and describes the current state only. User-facing text is Korean.
- The API key is never printed, committed, or pasted. Downloaded API data stays in `.cache/`. Committed samples have invented names and ids.
- Each task checks its code against `docs/MISTAKES.md` and ends with `npx tsc --noEmit --incremental false` clean, all of `tests/*.test.ts` passing, an updated `STATUS.md` (at most about 30 lines), and one commit with a plain Korean message, pushed. Then the owner runs the QA prompt.

## Review Focus

1. **A goal arrives before its scorer, then a second goal follows:** the second goal starts its own 5-minute wait. Pinned in Task 17.
2. **Two server instances store the same fixture at once:** the older response never replaces the newer one, and the halt time stays the earlier one. Pinned in Task 18.
3. **A phone with a wrong clock:** the match minute is still right. Pinned in Task 20.
4. **A player who changed clubs in winter:** both clubs' matches count, each once. Pinned in Task 14.
5. **An order while API-Football does not answer:** a clear rejection, no trade, no points moved. Pinned in Task 19.

## Extra Check of `buy-below-minus-10`

This section is fixed before any of its data is priced.

**Question.** Does buying a player who is already at -10% or lower earn a free profit? In seasons 2024 and 2025 the mean was +0.62%, with an interval of -0.08% to +1.42% against a limit of ±1.00%. Only 45 matches had such a trade, so the interval was too wide for a verdict.

**Data.** Regular-season matches of the eight supported leagues in seasons 2016 to 2022 (start years), all seven together. Season 2023 tuned the config, and 2024 and 2025 are used up. A sample of 20 matches from the middle of each league season (1,120 in total) showed two full lineups and player minutes in every match and grid places in all but two. The download takes about 1,075 calls.

**Why seven.** About 23 matches per season have such a trade, and one match varies by about 2.65 percentage points. From these, the chance of each outcome is:

| Seasons | Matches | Interval half-width | PASS if the true mean is 0 | +0.3% | +0.62% |
| --: | --: | --: | --: | --: | --: |
| 1 | 23 | 1.08 | 0% (under 30 matches) | 0% | 0% |
| 2 | 46 | 0.77 | 45% | 35% | 15% |
| 4 | 92 | 0.54 | 90% | 71% | 28% |
| 7 | 161 | 0.41 | 100% | 92% | 44% |

**Rules.**

- The config is the one printed in `docs/PRICING_BACKTEST.md`. The limit stays ±1.00%, with the same interval method, seed, 10-earlier-matches rule, and 30-match minimum.
- Only `buy-below-minus-10` decides, from these seven seasons alone. Earlier samples are not added.
- The other 19 checks are printed without a verdict. Older seasons had shorter stoppage time and mostly three substitutions, so the 2023 constants fit them less well. This also applies to the deciding check and is a known limit of the method.
- It runs once. If over 2% of the matches are unusable, nothing is judged or shown except the counts.

| Verdict | Consequence |
| :-- | :-- |
| PASS | The fairness gate is complete; phase 5 may start after phases 3 and 4 |
| FAIL | No switch. The owner decides on a rule change, which needs new unused matches to judge it |
| INCONCLUSIVE | No switch without the owner's decision on the numbers |

## File Map

| File | Responsibility |
| :-- | :-- |
| `scripts/pricing/judge.ts`, `scripts/backtestPricing.ts` | Command `judge-extra` |
| `src/lib/seasonTotals.ts` (new) | Season records to team and player totals, shared by backtest and app |
| `src/lib/fixtureRates.ts` (new) | Totals and lineup to `FixtureRates`, shared by backtest and app |
| `src/lib/repositories/fixturePricingInputsRepository.ts` (new) | `fixture_pricing_inputs`, insert if absent |
| `src/lib/kickoffRatesService.ts` (new) | Cron step that fixes rates before kickoff |
| `src/lib/matchFacts.ts` (new) | Settled facts, waiting state, halt time; pure |
| `src/lib/repositories/fixtureCacheRepository.ts` | Atomic update that ignores older data |
| `src/lib/providers/ApiFootballProvider.ts` | Raw fixtures by id, fresh detail |
| `src/lib/orders/orderPriceVerifier.ts` | Data age and settled checks |

---

### Task 10: Command for the extra check

**Files:** Modify `scripts/pricing/seasonStore.ts`, `scripts/pricing/judge.ts`, `scripts/backtestPricing.ts`; Test `tests/pricingJudge.test.ts`

**Interfaces:**
- Produces: `BACKTEST_SEASONS.extra = [2016, 2017, 2018, 2019, 2020, 2021, 2022]`; `judgeOnce({ ..., decidingChecks: readonly CheckId[], method: string })`; command `judge-extra`, report `docs/PRICING_BACKTEST_EXTRA.md`, same exit codes as `judge`. `collect` accepts the extra seasons through `--season`.

- [ ] Write failing tests: "only the deciding check gets a verdict" (another check far outside its limit does not change it); "an existing extra report stops the run with exit code 3 and loads nothing"; "more than 2% unusable matches shows only counts"; "the config equals the JSON block in docs/PRICING_BACKTEST.md" (`deepEqual` with `MATCH_PRICING_CONFIG`).
- [ ] Run `node --experimental-strip-types --test tests/pricingJudge.test.ts`. Expected: the new tests fail.
- [ ] Implement. `judge` passes all `CHECK_IDS`, so its report format does not change. The extra report states the rules above.
- [ ] Run the test again. Expected: PASS. Finish as in Global Constraints. Do not price any extra season.

### Task 11: Run the extra check once

Starts only when the owner says so.

- [ ] Download with `backtestPricing.ts collect --season=<year>` for each of the seven years. Expected: 56 lines with `complete`.
- [ ] Run `backtestPricing.ts judge-extra`. Commit the report whatever it says, add one line to the spec below the existing result, and tell the owner the verdict and its consequence.

## Phase 3: Season data

### Task 12: Merge `feature/season-radar-r2`

That branch already fixes both radar refresh bugs named in the spec and has its own QA. Fixing them again here would create two versions.

- [ ] Merge it into `claude/confident-cray-cvyhub`. A trial merge conflicts only in `README.md` and `STATUS.md`. Keep that branch's three-language README and add this branch's backtest commands to each language; combine both states in `STATUS.md`.
- [ ] Run all checks. Expected: the tests of both branches pass, among them `tests/radarRefreshService.test.ts`, `tests/playerSeasonStats.test.ts`, and `tests/pricingJudge.test.ts`.

### Task 13: One record per finished fixture

The refresh already downloads each finished fixture once for its lineup. The same response has the score and every player's minutes, goals, and assists, so the records cost no extra calls. They replace `player_season_stats` as the source of rates, because `/players` repeats a transferred player's season total under each club.

**Files:** Modify `src/db/schema.ts`, `src/lib/radarPercentile.ts` (type only), `src/lib/providers/ApiFootballProvider.ts`, `src/lib/radarRefreshService.ts`, `src/lib/repositories/playerSeasonStatsRepository.ts`; Create `scripts/migrations/2026-12-29-fixture-pricing.sql`; Test `tests/radarRefreshService.test.ts`, `tests/providerLedger.test.ts`

**Interfaces:**
- Produces:

```ts
interface SeasonFixtureRecord {
  fixtureId: number;
  kickoffMs: number;
  round: string;
  home: { teamId: number; goals: number };
  away: { teamId: number; goals: number };
  players: { id: number; minutes: number; goals: number; assists: number }[];
}
extractSeasonFixtureRecord(item: ApiFootballRawFixtureItem): SeasonFixtureRecord | null
```

  `FixtureLineupStarts.record?: SeasonFixtureRecord`; column `season_fixture_lineups.record_json jsonb` (nullable); `PlayerSeasonStatsRepository.listSeasonFixtureRecords(apiLeagueId, season): Promise<SeasonFixtureRecord[]>`.

- [ ] Write failing tests: a missing score, team id, kickoff, or player block gives `null`, never zeros; goals come from `score.fulltime`; a player without minutes is left out; a stored lineup without a record is requested again and then not a third time; a failed league stores no record.
- [ ] Implement. A row counts as stored only when it has a lineup and a record, so the 160 Premier League rows are requested once more (8 calls).
- [ ] The migration only adds the column here and the table of Task 14. It is not applied yet. Update **Source** in the spec's Match rates and section 7 of `docs/RADAR_PERCENTILE_RULES.md`. Finish as in Global Constraints.

### Task 14: Rates of one fixture

**Files:** Create `src/lib/seasonTotals.ts`, `src/lib/fixtureRates.ts`, `src/lib/repositories/fixturePricingInputsRepository.ts`; Modify `scripts/pricing/replay.ts`, `src/db/schema.ts`, the migration; Test `tests/fixtureRates.test.ts`

**Interfaces:**
- Consumes: `SeasonFixtureRecord`, `extractSeasonFixtureRecord` (Task 13).
- Produces: class `SeasonTotals` with `add(record)`, `team(id)`, `player(id)`, `league`; `computeFixtureRates(match, teamIds, totals, config): FixtureRates` (both moved out of `replay.ts`);

```ts
interface FixturePricingInputs {
  fixtureId: number;
  apiLeagueId: number;
  season: number;
  homeMatches: number; // earlier league matches, for the 10-match rule of public leagues
  awayMatches: number;
  rates: FixtureRates;
  computedAtMs: number;
}
buildFixturePricingInputs(item: ApiFootballRawFixtureItem, records: readonly SeasonFixtureRecord[], nowMs: number): FixturePricingInputs | null
interface FixturePricingInputsRepository {
  insertIfAbsent(inputs: FixturePricingInputs): Promise<void>;
  listByFixtureIds(ids: readonly number[], version: string): Promise<Map<number, FixturePricingInputs>>;
}
```

  Table `fixture_pricing_inputs`, primary key `(fixture_id, pricing_version)`, RLS on, no `anon` or `authenticated` grants.

- [ ] Save the output of `backtestPricing.ts check` first, as the comparison for the move.
- [ ] Write failing tests: `null` for an unsupported league, a round other than `Regular Season - <n>`, a lineup without 11 starters on each side, and a finished match; only regular-round records whose kickoff is at least 3 hours before this kickoff count; a player with records at two clubs gets the sum of both; a bench player gets rates; a second insert leaves the first row unchanged.
- [ ] Implement, with memory and Postgres repositories as in `playerSeasonStatsRepository.ts`.
- [ ] Run `backtestPricing.ts check` again. Expected: output identical to the saved one, so backtest and app share one formula. Finish as in Global Constraints.

### Task 15: Fix rates before kickoff

**Files:** Create `src/lib/kickoffRatesService.ts`; Modify `src/lib/providers/ApiFootballProvider.ts`, `src/lib/push/pushApiService.ts`, `src/app/api/cron/kickoff-notifications/route.ts`; Test `tests/kickoffRates.test.ts`, `tests/webPushAndCron.test.ts`

**Interfaces:**
- Consumes: Task 14.
- Produces: `ApiFootballProvider.fetchFixturesByIds(ids: readonly number[]): Promise<ApiFootballRawFixtureItem[]>` (at most 20, stops at the 1,000-call floor); `storeKickoffRates(deps): Promise<{ checked: number; stored: number; apiCalls: number }>`; `handleKickoffCronRequest` takes `storeKickoffRates?` and reports a failure as `kickoffRates` in `failedJobs`.

- [ ] Write failing tests: a supported-league fixture from 60 minutes before to 120 minutes after kickoff without a row is requested; one with a row, a cup match, or a match 61 minutes away is not; 21 fixtures take two calls; no lineup yet stores nothing and the next run asks again; a league season without any refresh run stores nothing, so near-neutral rates are never fixed by accident; a failure here still sends notifications and finalizes leagues.
- [ ] Implement. Fixtures come from the stored date lists of today and tomorrow (KST). When today's list is missing or over 24 hours old, load it once through `fetchMatchesForDate`.
- [ ] Finish as in Global Constraints.

### Task 16: Apply the migration and load eight leagues

Starts only when the owner says so; it changes the Supabase database. The migration only adds a nullable column and a new table.

- [ ] Apply `scripts/migrations/2026-12-29-fixture-pricing.sql` and check RLS and grants of the new table.
- [ ] Run `node --experimental-strip-types scripts/refreshRadarStats.ts --all`. Expected: eight leagues `REFRESHED`. The first Premier League load took 38 calls, so expect 300 to 400 in total.
- [ ] Compare one league's sums with its real table: team goals and matches must be equal. Record counts and calls in `STATUS.md`.

## Phase 4: Safe data

### Task 17: Settled match facts

**Files:** Create `src/lib/matchFacts.ts`; Modify `src/types/index.ts`, `src/lib/matchPricing.ts` (type import only), `src/lib/providers/apiFootballTimeline.ts`; Test `tests/matchFacts.test.ts`

The facts stay apart from `Match.events`, so today's prices do not move. Phase 5 passes them to the pricer.

**Interfaces:**
- Produces (`PricingClock` moves to `src/types/index.ts`; `ParsedTimeline` gains `isScoreKnown`):

```ts
interface PricingFacts {
  scoringTimeline: ScoringEntry[];
  events: ApiMatchEvent[]; // cards and substitutions
  score: { home: number; away: number };
  clock: PricingClock;
  stoppagePlayed?: { firstHalf?: number; secondHalf?: number };
}
interface UnsettledScore {
  sinceMs: number;
  clock: PricingClock; // when first seen
  /** Score minus listed goals; null while the score is missing. */
  missing: { home: number; away: number } | null;
  isResolved: boolean;
}
// new optional Match fields: pricingFacts, unsettled, haltedAtMs, detailFetchedAtMs
resolveMatchFacts(previous: Match | null, item: ApiFootballRawFixtureItem, nowMs: number):
  Pick<Match, "pricingFacts" | "unsettled" | "haltedAtMs">
```

- [ ] Write failing tests for these rules:
  - A settled snapshot replaces the facts and clears `unsettled`.
  - An unsettled one keeps the previous facts whole, clock and cards included.
  - After 5 minutes, or at once when regular time has ended, the score wins: missing goals are added without a scorer at `unsettled.clock`, surplus goals are removed latest first, and `isResolved` is true. The same mismatch in later snapshots does not start a new wait.
  - A different mismatch starts a new wait and keeps goals added earlier.
  - A missing score never times out while the match is live.
  - A goal added, removed, or given another side, scorer, or assist, and a red card added or removed, sets `haltedAtMs` to `nowMs` on a live match. A yellow card, an unchanged snapshot, and a finished match do not.
  - `detectedAt` is inherited by id. A live match without stored facts halts, because the age of its goals is unknown.
  - Half-time stores `status.extra` as `stoppagePlayed.firstHalf`; each half keeps the largest `extra` seen, also after the finished response with `null`.
  - `ET`, `BT`, `P`, `AET`, `PEN`, and `FT` give phase `FT`; `INT` and `SUSP` keep the previous clock.
- [ ] Implement. Name the facts fields in the spec's Settled scores section. Finish as in Global Constraints.

### Task 18: Store facts atomically with their age

**Files:** Modify `src/lib/repositories/fixtureCacheRepository.ts`, `src/lib/providers/ApiFootballProvider.ts`, `src/lib/matches/loadMatchesForDate.ts`, `src/app/api/matches/route.ts`; Test `tests/fixtureCacheRepository.test.ts`, `tests/apiFootballProvider.test.ts`, `tests/loadMatchesForDate.test.ts`

**Interfaces:**
- Consumes: `resolveMatchFacts` (Task 17).
- Produces: `FixtureCacheRepository.updateFixtureDetail({ fixtureId, fetchedAtMs, ttlMs, update: (stored: Match | null) => Match }): Promise<Match | null>`, which returns the row now stored, or null when storage failed. Response-only fields `Match.isScoreSettling?: boolean` and `Match.dataAgeMs?: number`.

- [ ] Write failing tests: a write older than the stored `detailFetchedAtMs` changes nothing and returns the stored match; the same holds for `patchFixtureInCachedDates` per match; a detail reused in a new date list keeps its old `detailFetchedAtMs`; after `clearCachesForTesting`-style loss of process memory but with the same repository, halt times and `detectedAt` are unchanged; responses contain neither `pricingFacts` nor `unsettled`; `events` and today's price of a stored sample match are the same as before.
- [ ] Implement. PostgreSQL uses one transaction with `SELECT ... FOR UPDATE` and an upsert that applies only when `fetched_at` is not newer. The date list is patched in a transaction too. `detailFetchedAtMs` is the time before the request is sent. Process memory and date lists hold the returned match.
- [ ] Check the transaction with two parallel writers on a local PostgreSQL. Without one, ask the owner before writing a test row to Supabase. Finish as in Global Constraints.

### Task 19: Orders only on fresh, settled data

**Files:** Modify `src/lib/providers/ApiFootballProvider.ts`, `src/lib/orders/orderPriceVerifier.ts`, `src/app/api/orders/route.ts`; Test `tests/apiValidationAndPriceVerification.test.ts`

**Interfaces:**
- Consumes: Task 18.
- Produces: `ApiFootballProvider.fetchFreshFixtureDetail(fixtureId: number, maxAgeMs: number): Promise<Match | null>` (reads the stored row, not process memory; parallel calls for one fixture share a request); `OrderPriceVerifierDeps.refreshFixture?` with that signature; constants `MAX_ORDER_DATA_AGE_MS = 20_000`, `KICKOFF_GUARD_MS = 60_000`.

| Case | Answer |
| :-- | :-- |
| Fresh data cannot be loaded | `503 QUOTE_STALE`, `실시간 시세를 갱신하고 있습니다. 잠시 후 다시 시도해주세요.` |
| Score not settled | `422 SCORE_UNSETTLED`, `득점을 확인하고 있습니다. 잠시 후 다시 시도해주세요.` |
| `haltedAtMs` within 30 seconds | today's halt answer, for players of both teams |

- [ ] Write failing tests: data 20 seconds old is used, 20.001 seconds is refreshed; the guard starts exactly 60 seconds before kickoff; a stored `UPCOMING` match past its kickoff is refreshed and priced as live; a refresh that says `FT` rejects the order; a timeout, a 429, and under 500 remaining daily calls all give 503 with no ledger entry; a static `p-*` player in a real match follows the same rules; a demo match never calls `refreshFixture`; a client time cannot shorten a halt.
- [ ] Implement as one step after the server match is resolved and before its status is read; find the player again in the refreshed lineup. Finish as in Global Constraints.

### Task 20: Show the waiting state and a correct minute

**Files:** Modify `src/lib/matchSync.ts`, `src/store/slices/syncMatchPlayers.ts`, `src/components/PlayerOrderPanel.tsx`, `src/components/TradeBottomSheet.tsx`, and the shared score header; Test `tests/matchSync.test.ts`, `tests/tradeStoreSlices.test.ts`

- [ ] Write failing tests: `clockSyncedAtMs` is the receive time minus `dataAgeMs`, so a device clock that is 10 minutes wrong gives the same minute; a response without `dataAgeMs` behaves as today; an older response does not move the minute back; `QUOTE_STALE` and `SCORE_UNSETTLED` leave points and holdings unchanged and show the server's message.
- [ ] Implement. While `isScoreSettling` is true, show `득점 확인 중` beside the score and disable the order buttons.
- [ ] Check 375x812 and 1440x900 in demo mode and with a stored live sample, with zero console errors after a full reload. Finish as in Global Constraints.

## Left for Phase 5

Attach stored rates and facts to the matches the pricer reads, replace `clock.minute || 45` in the verifier, set player halt times in the store, stop reading `normalizeApiFootballEvents` for prices, and close public league creation. The 20-second refresh and the call budget shared by all instances are phase 6.
