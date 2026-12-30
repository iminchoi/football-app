# Live Pricing v3, Extra Check and Phases 3 and 4 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status:** Tasks 10 to 19 are done; the extra check passes.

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
- Each task checks its code against `docs/MISTAKES.md` and ends with `npx tsc --noEmit --incremental false` clean, all of `tests/*.test.ts` passing, an updated `STATUS.md` (at most about 30 lines), and one commit with a plain Korean message, pushed. An independent read-only QA follows; the next task starts after its approval.

## Review Focus

1. **A goal arrives before its scorer, then a second goal follows:** the second goal starts its own 5-minute wait. Pinned in Task 17.
2. **Two server instances store the same fixture at once:** the older response never replaces the newer one, also when no row exists yet, and a halt time once stored is not moved. Pinned in Task 18.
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
- It runs once. Whatever the verdict, this check is not judged again on more seasons or other leagues with the same config.
- If over 2% of the matches are unusable, nothing is judged or shown except the counts. No season or league is dropped to get below 2%. A reading defect may be fixed and the command run again, because no price result was seen; otherwise the owner decides.

| Verdict | Consequence |
| :-- | :-- |
| PASS | The fairness gate is complete; phase 5 may start after phases 3 and 4 |
| FAIL | No switch. The owner decides on a rule change, which needs new unused matches to judge it |
| INCONCLUSIVE | No switch without the owner's decision on the numbers. Likely if the true mean is near the limit: at +0.62% in 56% of cases, at +1.00% in 95% |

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
- Produces: `BACKTEST_SEASONS.extra = [2016, 2017, 2018, 2019, 2020, 2021, 2022]`; `JUDGEMENTS` (report file, seasons, deciding checks, command name, and method text of `judge` and `judge-extra`) and `judgeOnce({ ...judgement, loadFixtures, config })`; command `judge-extra`, report `docs/PRICING_BACKTEST_EXTRA.md`, same exit codes as `judge`. `collect` accepts an extra season only through `--season`; without it, it still loads the three original seasons.

- [x] Write failing tests: "only the deciding check gets a verdict" (another check far outside its limit does not change it); "an existing extra report stops the run with exit code 3 and loads nothing"; "more than 2% unusable matches shows only counts"; "`collect` without `--season` never selects an extra season"; "the config equals the JSON block in docs/PRICING_BACKTEST.md" (`deepEqual` with `MATCH_PRICING_CONFIG`).
- [x] Run `node --experimental-strip-types --test tests/pricingJudge.test.ts`. Expected: the new tests fail.
- [x] Implement. `judge` passes all `CHECK_IDS`, so its report format does not change. The extra report names its own command and all seven seasons, and states the rules above.
- [x] Run the test again. Expected: PASS. Finish as in Global Constraints. Do not price any extra season.

### Task 11: Run the extra check once

Starts only when the owner says so.

- [x] Download with `backtestPricing.ts collect --season=<year>` for each of the seven years. Expected: 56 lines with `complete`.
- [x] Run `backtestPricing.ts judge-extra`. Commit the report whatever it says, add one line to the spec below the existing result, and tell the owner the verdict and its consequence.

## Phase 3: Season data

### Task 12: Merge `feature/season-radar-r2`

That branch already fixes both radar refresh bugs named in the spec and has its own QA. Fixing them again here would create two versions.

- [x] Merge it into `claude/confident-cray-cvyhub`. A trial merge conflicts only in `README.md` and `STATUS.md`. Keep that branch's three-language README and add this branch's backtest commands to each language; combine both states in `STATUS.md`.
- [x] Run all checks. Expected: the tests of both branches pass, among them `tests/radarRefreshService.test.ts`, `tests/playerSeasonStats.test.ts`, and `tests/pricingJudge.test.ts`.

### Task 13: One record per finished fixture

The refresh already downloads each finished fixture once for its lineup. The same response has the score and every player's minutes, goals, and assists, so the records cost no extra calls. They replace `player_season_stats` as the source of rates, because `/players` repeats a transferred player's season total under each club.

**Files:** Modify `src/db/schema.ts`, `src/lib/radarPercentile.ts` (type only), `src/lib/providers/ApiFootballProvider.ts`, `src/lib/radarRefreshService.ts`, `src/lib/repositories/playerSeasonStatsRepository.ts`; Modify the spec and `docs/RADAR_PERCENTILE_RULES.md`; Create `scripts/migrations/2026-12-29-fixture-pricing.sql`; Test `tests/radarRefreshService.test.ts`, `tests/seasonFixtureRecord.test.ts`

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

- [x] Write failing tests: a missing score, team id, kickoff, or player block gives `null`, never zeros; goals come from `score.fulltime`; a player whose minutes are not a number is left out, as in `replay.ts`; a stored lineup without a record is requested again, and once the record is stored not anymore; **a fixture requested again counts once per player**, so the starts behind the detailed position do not double; a failed league stores no record.
- [x] Implement. A row counts as stored only when it has a lineup and a record, so the 160 Premier League rows are requested once more (8 calls). Merge stored and new lineups in a `Map` by `fixtureId`, the new one winning. A fixture that never gets player statistics is asked for in each daily refresh, like one without a lineup today; that costs at most one call per 20 such fixtures, and season 2025 has none in 2,926.
- [x] The migration only adds the column here and the table of Task 14. It is not applied yet. Update **Source** in the spec's Match rates and section 7 of `docs/RADAR_PERCENTILE_RULES.md`. Finish as in Global Constraints.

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

- [x] Save the output of `backtestPricing.ts check` first, as the comparison for the move.
- [x] Write failing tests: `null` for an unsupported league, a round other than `Regular Season - <n>`, a lineup without 11 starters on each side, and any status other than `NS`, `1H`, `HT`, and `2H`; only regular-round records whose kickoff is at least 3 hours before this kickoff count; a player with records at two clubs gets the sum of both; a bench player gets rates; a second insert leaves the first row unchanged.
- [x] Implement, with memory and Postgres repositories as in `playerSeasonStatsRepository.ts`.
- [x] Run `backtestPricing.ts check` again. Expected: output identical to the saved one, so backtest and app share one formula. Finish as in Global Constraints.

### Task 15: Fix rates before kickoff

**Files:** Create `src/lib/kickoffRatesService.ts`; Modify `src/lib/providers/ApiFootballProvider.ts`, `src/lib/push/pushApiService.ts`, `src/app/api/cron/kickoff-notifications/route.ts`; Test `tests/kickoffRates.test.ts`, `tests/webPushAndCron.test.ts`

**Interfaces:**
- Consumes: Task 14.
- Produces: `ApiFootballProvider.fetchFixturesByIds(ids: readonly number[]): Promise<ApiFootballRawFixtureItem[]>` (at most 20, stops at the 1,000-call floor); `storeKickoffRates(deps): Promise<{ checked: number; stored: number; apiCalls: number }>`; `handleKickoffCronRequest` takes `storeKickoffRates?` and reports a failure as `kickoffRates` in `failedJobs`.

- [x] Write failing tests: a supported-league fixture from 60 minutes before to 120 minutes after kickoff without a row is requested; one with a row, a cup match, or a match 61 minutes away is not; 21 fixtures take two calls; no lineup yet stores nothing and the next run asks again; at 23:05 KST a match at 00:00 is found although nobody opened tomorrow's list; a league without a refresh run is skipped before any call; a fixture whose season differs from `LeagueRadarRun.season` stores nothing, so near-neutral rates are never fixed by accident; a failure here still sends notifications and finalizes leagues; the step also runs when `finalizeLeagues` is not given.
- [x] Implement. Fixtures come from the stored date lists. The lists needed are the KST dates of 120 minutes ago and of 60 minutes from now, so a late lineup is still found after midnight; one that is missing or over 24 hours old is loaded once through `fetchMatchesForDate`. One in seven matches of season 2025 kicked off between 00:00 and 00:59 KST.
- [x] Also store nothing for a league whose run counts finished fixtures while no record is stored, as between the migration and that league's next refresh.
- [x] Known difference from the backtest, to note in the spec: a league refreshes once a day, so a match that ended earlier the same day may be missing from the rates.
- [x] Finish as in Global Constraints.

### Task 16: Apply the migration and load eight leagues

Starts only when the owner says so; it changes the Supabase database. The migration only adds a nullable column and a new table.

- [x] Apply `scripts/migrations/2026-12-29-fixture-pricing.sql` and check RLS and grants of the new table.
- [x] Run `node --experimental-strip-types scripts/refreshRadarStats.ts --all`. Expected: eight leagues `REFRESHED`. The first Premier League load took 38 calls, so expect 300 to 400 in total.
- [x] Compare one league's sums with its real table: team goals and matches must be equal. Record counts and calls in `STATUS.md`.

## Phase 4: Safe data

### Task 17: Settled match facts

**Files:** Create `src/lib/matchFacts.ts`; Modify `src/types/index.ts`, `src/lib/matchPricing.ts` (type import only), `src/lib/providers/apiFootballTimeline.ts`, the spec; Test `tests/matchFacts.test.ts`, `tests/apiFootballTimeline.test.ts`

**Interfaces:**
- Produces (`PricingClock` moves to `src/types/index.ts`; `ParsedTimeline` gains `isScoreKnown`; `ScoringEntry` gains `isInferred?: boolean`):

```ts
interface PricingFacts {
  scoringTimeline: ScoringEntry[]; // listed goals minus ignored ones, plus inferred ones
  ignoredGoalIds?: string[]; // listed goals the score does not contain
  events: ApiMatchEvent[]; // cards and substitutions
  score: { home: number; away: number };
  clock: PricingClock;
}
/** Present only while waiting; orders are paused exactly as long. */
interface UnsettledScore {
  sinceMs: number; // when `difference` last changed
  difference: { home: number; away: number }; // above 0: goals missing; below 0: too many listed
  seen: { side: "HOME" | "AWAY"; clock: PricingClock }[]; // score increases since the stored facts
  isScoreMissing?: boolean; // the latest response had no usable score
}
// new optional Match fields: pricingFacts, unsettled, haltedAtMs, detailFetchedAtMs
resolveMatchFacts(previous: Match | null, item: ApiFootballRawFixtureItem, nowMs: number):
  Pick<Match, "pricingFacts" | "unsettled" | "haltedAtMs" | "stoppagePlayed">
```

**Which score and clock count**

| Status | Score | Clock |
| :-- | :-- | :-- |
| `1H`, `HT`, `2H` | `goals` | own phase and minute |
| `INT`, `SUSP`, `LIVE` | `goals` | as stored; without stored facts, `1H` up to minute 45, else `2H` |
| `ET`, `BT`, `P`, `AET`, `PEN` | `score.fulltime`; never `goals`, which can hold extra-time goals | `FT` |
| `FT` | `score.fulltime`, else `goals` | `FT` |
| anything else (`NS`, `TBD`, `PST`, `CANC`, `ABD`, `AWD`, `WO`) | not read | facts stay as stored, waiting ends |

After regular time without a score, the stored facts' score counts when nothing is waiting and the listed goals agree with it; otherwise there is no score.

**Matching.** With a known score, do this for each side on every snapshot, always starting from the stored facts:

1. Slots are the goals of the stored facts, listed and inferred, plus `seen`. While there are more slots than the score, drop the latest `seen`; while there are fewer, add a `seen` slot at the present clock.
2. Leave out the listed goals in `ignoredGoalIds`. If a listed goal of the stored facts has no match in the rest, and goals are still missing, take ignored goals of this side back, latest first, one for each. A score increase alone never takes one back: after a cancelled goal it is a new goal.
3. Pair the listed goals with the slots one to one, the closest in time first. A goal more than 2 minutes later than an inferred or `seen` slot cannot take it, because the score had already counted that slot; a slot at 45 or 90 without a stoppage minute stays open until the end of the half. A corrected scorer has a new id and so stays on their own goal, and a late scorer takes the inferred goal of that minute.
4. An inferred goal without a partner still counts. `difference` is the score minus the listed goals minus these inferred goals.

Counting how many goals are new is not enough: when a 50' goal arrives together with its score, a count would let it replace the inferred goal of 30'.

**Transitions**

| Snapshot | Result |
| :-- | :-- |
| `difference` is 0 on both sides | Settled: facts take the listed goals, the unpaired inferred ones, cards, and clock; `unsettled` is removed. Later cards and minutes still arrive in a match with inferred goals |
| `difference` is not 0 | Waiting: stored facts stay whole. `sinceMs` restarts only when `difference` changes |
| Waiting for 5 minutes, or the clock is `FT` | The score wins. Missing: unpaired slots that are not inferred, earliest first, become inferred goals at their own clock. Too many: remove inferred goals first, then ignore listed ones, latest first. Then settled |
| No score, match not finished | Waiting without an end: `isScoreMissing` is set; `sinceMs`, `difference`, and `seen` stay as stored (now, 0, and empty if there was no wait) |
| No score, match finished (`FT`, `AET`, `PEN`) | Facts stay as stored, or absent; `unsettled` is removed |

Without stored facts, a waiting match has no `pricingFacts` until it settles.

- [x] Write one failing test per table row, and these sequences:
  - 1-0 without an event at 30', settled at 35', red card at 38': the card and the clock arrive, and there is no new wait.
  - The same match goes to 2-0 without an event at 40': exactly two goals after the wait, at 30' and 40'.
  - The scorer of the 30' goal arrives at 37', before any other goal: settled at once, no new wait.
  - It arrives at 42' instead, while the 40' goal waits: the wait goes on, then one listed and one inferred goal, never three. If the 40' scorer arrives at 42', it settles at once with the inferred 30' goal kept.
  - Inferred goal at 30', then a 50' goal in score and list together: settled at once with both goals.
  - Listed goal at 20' and inferred goal at 30'; the 20' scorer is corrected: both goals keep their minutes, no wait.
  - Waiting since 30', no score at 32', score back at 33': settled at 35' with the goal at 30'.
  - A goal is ignored after VAR; at 60' the same side scores without an event: inferred at 60', and the 60' scorer who arrives at 66' takes it. A goal of the other side does not bring the ignored one back either.
  - Goals at 15' (cancelled, but still listed) and 16' (valid): the 16' goal is ignored first, and comes back when the provider removes the 15' goal.
  - `FT` without a score while waiting: facts stay, `unsettled` is gone. The same as a first response leaves neither.
  - The provider first lists the goal, then the score drops (VAR), then a new goal follows.
  - Extra time at 105' with `goals` 2-1 and `fulltime` null after a stored 1-1 stays 1-1.
- [x] Add a seeded test with random score delays, late or corrected scorers, cancelled goals, and responses without a score: whenever a match is settled, its goals equal the score, and no wait lasts longer than 5 minutes after the last change while the score is known.
- [x] Write failing tests for halts: a goal added, removed, or given another side, scorer, or assist, or changed to or from an own goal, and a red card added, removed, or given to the other team, sets `haltedAtMs` to `nowMs` on a live match. Yellow cards and finished matches do not. An unchanged snapshot keeps the stored `haltedAtMs`. A live match without stored facts halts only when it already has a goal or a red card, so a 0-0 kickoff does not. `detectedAt` is inherited by id.
- [x] Write failing tests for stoppage: `extra` counts only in `1H` at minute 45, at `HT`, and in `2H` at minute 90, never in extra time; each half keeps the largest value, also after the finished response with `null`.
- [x] Implement. Describe the facts fields and both tables in the spec's Settled scores section. Finish as in Global Constraints.

### Task 18: Store facts atomically with their age

**Files:** Modify `src/lib/matchFacts.ts`, `src/types/index.ts`, `src/lib/repositories/fixtureCacheRepository.ts`, `src/lib/providers/ApiFootballProvider.ts`, `src/lib/matches/loadMatchesForDate.ts`, `src/app/api/matches/route.ts`; Test `tests/fixtureCacheRepository.test.ts`, `tests/apiFootballProvider.test.ts`, `tests/loadMatchesForDate.test.ts`

**Interfaces:**
- Consumes: `resolveMatchFacts` (Task 17).
- Produces: `FixtureCacheRepository.updateFixtureDetail({ fixtureId, fetchedAtMs, ttlMs, update: (stored: Match | null) => Match }): Promise<Match | null>`, which returns the row now stored, or null when storage failed; it is the only way to write a detail. `setMatchesByDate` returns the stored list record, or null, in the same way. `toClientMatch(match: Match, nowMs: number): Match` in `src/lib/matchFacts.ts`, which removes `pricingFacts`, `unsettled`, `haltedAtMs`, `stoppagePlayed`, `detailFetchedAtMs`, and `providerStatus` and adds `isScoreSettling?: boolean` (`unsettled` is present) and `dataAgeMs?: number`. New optional `Match` field `providerStatus` keeps the provider's short status (`NS`, `SUSP`, `ABD`), because `rawStatus` turns every unknown one into `SCHEDULED`. `loadMatchesForDate` (also used by the home page) and the `fixtureId` branch of `GET /api/matches` both use it.

- [x] Write failing tests: two writers that both start without a row end with one halt time and the newer data; a write older than the stored `detailFetchedAtMs` changes nothing and returns the stored match; the same holds per match for `patchFixtureInCachedDates` and `setMatchesByDate`; a match at 20:00 UTC is patched in the list of the next KST date, checked by key and not only through the memory repository; a detail reused in a new date list keeps its old `detailFetchedAtMs`, and a match known only from a date list has none; when storage fails, the page still shows the fetched match but process memory keeps no facts from it; after `clearCachesForTesting`-style loss of process memory but with the same repository, halt times and `detectedAt` are unchanged; responses contain none of the server-only fields; `events`, their inherited `detectedAt`, and today's price of a stored sample match are the same as before.
- [x] Implement. Each PostgreSQL write is one transaction that first takes `pg_advisory_xact_lock` on the cache key, because `SELECT ... FOR UPDATE` locks nothing while the row does not exist. It then reads the row, returns it unchanged when it is newer, and otherwise writes the updated match. `patchFixtureInCachedDates` looks up the KST date; the UTC date would miss two of three matches (1,962 of 2,926 in season 2025). A match without a detail is as old as its list, so the order of two writes does not matter; process memory follows the same rules (`mergeDateList`, `patchDateList`). A new date list reuses a detail only with the same `providerStatus` and score, and takes a list item as a detail only when it carries lineups and, after kickoff, events. `detailFetchedAtMs` is the time before the request is sent. Process memory and date lists hold the returned match.
- [x] Check the transaction with two parallel writers on a local PostgreSQL. Without one, ask the owner before writing a test row to Supabase. Finish as in Global Constraints.

### Task 19: Orders only on fresh, settled data

**Files:** Modify `src/lib/providers/ApiFootballProvider.ts`, `src/lib/orders/orderPriceVerifier.ts`, `src/app/api/orders/route.ts`; Test `tests/apiValidationAndPriceVerification.test.ts`, `tests/apiFootballProvider.test.ts`

**Interfaces:**
- Consumes: Task 18.
- Produces: `ApiFootballProvider.fetchFreshFixtureDetail(fixtureId: number, maxAgeMs: number): Promise<Match | null>` (parallel calls for one fixture share a request). It reads the stored row, not process memory, and decides in this order: finished → return it; under 500 known remaining calls → null; at most `maxAgeMs` old → return it; otherwise request; `OrderPriceVerifierDeps.refreshFixture?` with that signature and `hasRealFeed?` (an API key is configured); constants `MAX_ORDER_DATA_AGE_MS = 20_000`, `KICKOFF_GUARD_MS = 60_000`.

For a real match that is not finished, from 60 seconds before kickoff on, the verifier always calls `refreshFixture`. It never judges the age itself: its own copy may come from a date list, and a fresh copy would skip the call limit.

| Case | Answer |
| :-- | :-- |
| Match already finished in storage | today's `FT` rejection, without a call |
| Fresh data cannot be loaded or stored, or under 500 daily calls are known to be left, even if stored data is fresh | `503 QUOTE_STALE`, `실시간 시세를 갱신하고 있습니다. 잠시 후 다시 시도해주세요.` |
| `providerStatus` is `INT`, `SUSP`, or `ABD`, with or without stored facts | `503 QUOTE_STALE`, instead of today's order at the base price |
| `unsettled` is present | `422 SCORE_UNSETTLED`, `득점을 확인하고 있습니다. 잠시 후 다시 시도해주세요.` |
| `haltedAtMs` within 30 seconds | today's halt answer, for players of both teams |

- [x] Write failing tests: data 20 seconds old is used, 20.001 seconds is refreshed; the guard starts exactly 60 seconds before kickoff; a stored `UPCOMING` match past its kickoff is refreshed and priced as live; a refresh that says `FT` rejects the order; a timeout, a 429, and under 500 remaining daily calls (also with a stored row that is 10 seconds old) all give 503 with no ledger entry; so does `ABD` as the first response ever stored for a match; a static `p-*` player in a real match follows the same rules; one left out of the refreshed lineup is not priced from that match; an `af-<id>` in the request that is not stored is loaded or answered with 503, never priced from a demo fixture; with an API key configured and no stored list for today, a static player's order gets 503; without a key, demo matches never call `refreshFixture`; orders pass again 30 seconds after a wait has ended; a client time cannot shorten a halt.
- [x] Implement as one step after the server match is resolved and before its status is read; run the same ownership checks again on the refreshed match, among them `isPlayerExcludedByConfirmedLineup`. Extend `RejectedOrderQuote` with the two codes and status 503. The call count is the one this process knows; the shared one is phase 6. Finish as in Global Constraints.

### Task 20: Show the waiting state and a correct minute

**Files:** Modify `src/lib/matchSync.ts`, `src/store/slices/syncMatchPlayers.ts`, `src/store/slices/portfolioSlice.ts`, `src/components/PlayerOrderPanel.tsx`, `src/components/TradeBottomSheet.tsx`, `src/components/matches/MatchListParts.tsx` (`MatchCardHeader`), `src/components/market/MatchTimelineChart.tsx`; Test `tests/matchSync.test.ts`, `tests/tradeStoreSlices.test.ts`, `tests/leagueStore.test.ts`

- [ ] Write failing tests: `clockSyncedAtMs` is the receive time minus `dataAgeMs`, so a device clock that is 10 minutes wrong gives the same minute; minute 30 with an age of 2 minutes shows 32 at once; a response without `dataAgeMs` behaves as today; an older response does not move the minute back; `QUOTE_STALE` and `SCORE_UNSETTLED` leave points and holdings unchanged and show the server's message; so do an HTML 503 and a request without an answer, which today fill the order on the device only; `isScoreSettling` going from true to false alone updates the store.
- [ ] Implement. While `isScoreSettling` is true, show `득점 확인 중` beside the score in both score headers and as the reason next to the disabled order buttons. Remove the device-only fill from the `catch` of `submitOrder`; the path without `window` stays. `tests/leagueStore.test.ts` expects that fill in its case (3); change it to a failed order with unchanged points and holdings.
- [ ] Check 375x812 and 1440x900 in demo mode and with a stored live sample, with zero console errors after a full reload. Finish as in Global Constraints.

## Left for Phase 5

Attach stored rates and facts to the matches the pricer reads, replace `clock.minute || 45` in the verifier, set player halt times in the store, stop reading `normalizeApiFootballEvents` for prices, and close public league creation. The 20-second refresh and the call budget shared by all instances are phase 6.
