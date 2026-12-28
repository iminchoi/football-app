# Live Pricing v3, Phases 1 and 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the v3 pricing function and prove or disprove its fairness on real finished matches, without changing any live price.

**Architecture:** A pure pricer (`src/lib/matchPricing.ts`) reads a `Match`, its stored rates, and one config object. A simulator and a backtest run that same function. The backtest downloads finished seasons once, replays them in kickoff order with rates built only from earlier matches, tunes the config on the oldest season, and judges it once on the two newer ones.

**Tech Stack:** TypeScript, `node:test`, `node --experimental-strip-types`, API-Football v3. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-28-live-pricing-v3-design.md`

## Global Constraints

- **No live effect.** Nothing under `src/app`, `src/components`, or `src/store` imports the new modules. Do not change `weights.ts`, `priceEngine.ts`, `orderGate.ts`, `marketTick.ts`, or `utils/tier.ts`; the switch is phase 5.
- Imports inside `src/lib`, `scripts`, and `tests` are relative with a `.ts` extension. No `any`, no `@ts-ignore`, no `eslint-disable`.
- Repository text is English and describes the current state only. User-facing text is Korean.
- The API key comes only from `API_FOOTBALL_KEY` or the environment's network secret. Never print, commit, or paste it.
- Downloaded API data stays in `.cache/` (gitignored). Committed samples have invented names and ids.
- All returns in code are fractions (`0.08`), not percentages.
- Each task ends with `npx tsc --noEmit --incremental false` clean, all of `tests/*.test.ts` passing, an updated `STATUS.md` (at most about 30 lines), and one commit with a plain Korean message of one or two lines.

## Review Focus

1. **A red card for someone not on the pitch** (bench, coach, already replaced): neither team's rates change. Pinned in Task 3.
2. **An old cached match without `scoringTimeline`:** goals and assists in `events` are still priced; only own goals are missing. Pinned in Task 2.
3. **A substitute who comes on in the minute of a goal:** no team effect from that goal, but their own goal in that minute counts. Pinned in Task 2.
4. **An incomplete lineup on either side:** everyone stays at the base price, and the backtest skips and counts the match. Pinned in Tasks 2 and 7.
5. **Two players with the same surname on opposite teams:** an event with an id prices only the player with that id. Pinned in Task 2.

## File Map

| File | Responsibility |
| :-- | :-- |
| `src/lib/matchPricingConfig.ts` | Every v3 number, in one typed object |
| `src/lib/matchRates.ts` | Team strength, player rates, on-pitch shares |
| `src/lib/matchPricing.ts` | The pricer |
| `src/lib/providers/apiFootballTimeline.ts` | Raw API-Football events to scoring timeline, cards, and substitutions |
| `src/types/index.ts` | Optional fields only |
| `scripts/pricing/gate.ts` | Intervals and verdicts |
| `scripts/pricing/seasonStore.ts` | Resumable download |
| `scripts/pricing/replay.ts` | Walk-forward rates and trade samples |
| `scripts/simulateBalance.ts` | Synthetic matches through the pricer |
| `scripts/backtestPricing.ts` | Command line: `collect`, `tune`, `check`, `judge` |

Tasks 1 to 4 need no API key. Tasks 5 to 9 do.

---

### Task 1: Config, types, and match rates

**Files:**
- Create: `src/lib/matchPricingConfig.ts`, `src/lib/matchRates.ts`
- Modify: `src/types/index.ts`
- Test: `tests/matchRates.test.ts`

**Interfaces produced:**

```ts
// src/types/index.ts
export interface ScoringEntry { id: string; minute: number; extraMinute?: number; side: "HOME" | "AWAY";
  scorerId?: string; assistId?: string; isOwnGoal?: boolean; detectedAt?: number }
export interface FixtureRates { version: string; teamGoals: { home: number; away: number };
  /** Keyed by lineup player id (`af-p-<id>`). */
  players: Record<string, { goalRate: number; assistRate: number }> }
// Match gains: scoringTimeline?: ScoringEntry[]; pricingRates?: FixtureRates;
//              stoppagePlayed?: { firstHalf?: number; secondHalf?: number }
// ApiMatchEvent gains: extraMinute?: number

// src/lib/matchPricingConfig.ts
export type PricingPositionGroup = "ST" | "AM" | "CM" | "DF" | "GK";
export interface MatchPricingConfig { /* the fields below */ }
export const MATCH_PRICING_CONFIG: MatchPricingConfig;
export function getPricingPositionGroup(position: string): PricingPositionGroup;
/** `positionRates` for a goalkeeper or an entry with a formation grid, else `benchRates` of its position line. */
export function getPositionRates(entry: { position?: string; grid?: string }, config?: MatchPricingConfig):
  { goals: number; assists: number; yellowCards: number };

// src/lib/matchRates.ts
export interface TeamTotals { matches: number; scored: number; conceded: number }
export interface LeagueTotals { matches: number; homeGoals: number; awayGoals: number }
export function computeTeamGoals(home: TeamTotals, away: TeamTotals, league: LeagueTotals,
  config?: MatchPricingConfig): { home: number; away: number };
export function computePlayerRate(count: number, minutes: number, positionRate: number,
  config?: MatchPricingConfig): number;
export function computeOnPitchShares(players: readonly { id: string; goalRate: number; assistRate: number }[],
  config?: MatchPricingConfig): Map<string, { goalShare: number; assistShare: number }>;
```

Config values, all from the spec:

```ts
{
  version: "v3",
  priceLimit: 0.3,
  weights: { goal: 0.08, assist: 0.04, teamGoal: 0.01, conceded: -0.02, yellowCard: -0.025, redCard: -0.15 },
  cleanSheet: { halfTime: 0.02, minute75: 0.025 },
  goalTiming: { firstHalf: 0.43, firstHalfStoppage: 0.02, secondHalf: 0.5, secondHalfStoppage: 0.05 },
  averageStoppageMinutes: { firstHalf: 3, secondHalf: 6 },
  neutralTeamGoals: 1.4,
  teamGoalsRange: { min: 0.4, max: 3.2 },
  minLeagueMatches: 20,           // fewer finished league matches: neutral team goals
  shrinkage: { team: 5, player: 8 },
  playerShareOfGoals: { scored: 0.97, assisted: 0.7 },
  positionRates: {
    ST: { goals: 0.34, assists: 0.12, yellowCards: 0.1 },
    AM: { goals: 0.21, assists: 0.16, yellowCards: 0.12 },
    CM: { goals: 0.1, assists: 0.1, yellowCards: 0.15 },
    DF: { goals: 0.035, assists: 0.055, yellowCards: 0.18 },
    GK: { goals: 0.001, assists: 0.005, yellowCards: 0.02 },
  },
  // The provider gives substitutes a line but no grid; the app invents their detailed position by list order.
  benchRates: {
    FW: { goals: 0.275, assists: 0.14, yellowCards: 0.11 },   // mean of ST and AM
    MF: { goals: 0.155, assists: 0.13, yellowCards: 0.135 },  // mean of AM and CM
    DF: { goals: 0.035, assists: 0.055, yellowCards: 0.18 },
  },
  cards: { firstHalfShare: 0.35, directRed: 0.003, bookedRed: 0.04 }, // reds per full match in that state
  redCard: { shortHanded: 0.6, opponent: 1.45 },
}
```

- [ ] **Step 1: Write failing tests** in `tests/matchRates.test.ts` (`close` is `Math.abs(a - b) < 5e-5`):

```ts
it("scales both teams by strength", () => {
  const g = computeTeamGoals({ matches: 10, scored: 20, conceded: 5 }, { matches: 10, scored: 5, conceded: 20 },
    { matches: 100, homeGoals: 150, awayGoals: 120 });
  assert.ok(close(g.home, 2.61751) && close(g.away, 0.40402));
});
it("treats a team without matches as average", () => {
  const none = { matches: 0, scored: 0, conceded: 0 };
  assert.deepEqual(computeTeamGoals(none, none, { matches: 100, homeGoals: 150, awayGoals: 120 }), { home: 1.5, away: 1.2 });
});
it("uses neutral goals below 20 league matches", () => { /* league.matches 19, or no goal in the league -> { home: 1.4, away: 1.4 } */ });
it("keeps a scoreless team finite and clamped", () => {
  /* home scored 0 in 30 matches, away conceded 0 in 30 -> home === 0.4 */ });
it("pulls a player rate towards the position", () => assert.ok(close(computePlayerRate(9, 1350, 0.34), 0.50957)));
it("adds shares up to 0.97 and 0.70 for any eleven", () => {
  /* a 4-3-3, a 4-2-3-1, and ten players with one 0.9 striker; no share above 0.97 */ });
it("splits equally when every rate is zero", () => { /* 11 players -> goalShare 0.97 / 11 */ });
it("groups LAM, CAM, RAM, LW, RW as AM and DM, CM as CM", () => { /* getPricingPositionGroup */ });
it("uses line rates without a grid", () => {
  /* LW, ST, RW without grid -> benchRates.FW; DM, CM, CAM without grid -> benchRates.MF; ST with grid -> positionRates.ST;
     GK without grid -> positionRates.GK */ });
```

- [ ] **Step 2: Run** `node --experimental-strip-types --test tests/matchRates.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** League average per team and match is `(homeGoals + awayGoals) / (2 * matches)`. Unknown positions fall back to the group of `normalizeDetailedPosition(position)`, and lines come from `getPositionLine` of that result.
- [ ] **Step 4: Run the test again.** Expected: PASS.
- [ ] **Step 5: Commit:** `선수와 팀의 기대 득점을 계산하는 기능 추가`

### Task 2: Pricer without red-card team effects

**Files:**
- Create: `src/lib/matchPricing.ts`, `tests/support/matchPricingFixture.ts`
- Test: `tests/matchPricing.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:

```ts
export interface PricingClock { phase: "PRE" | "1H" | "HT" | "2H" | "FT"; minute: number; stoppageMinute?: number }
export interface PricedPlayer { id: string; name: string; englishName?: string; position: Position }
export interface MinuteReturn { phase: "1H" | "HT" | "2H"; minute: number; stoppageMinute?: number;
  value: number /* clamped return */; price: number }
export type PricedEventType = "GOAL" | "ASSIST" | "TEAM_GOAL" | "CONCEDED" | "YELLOW_CARD" | "RED_CARD"
  | "TEAM_RED_CARD" | "OPPONENT_RED_CARD" | "SUB_IN" | "SUB_OUT";
export interface PricedEvent { type: PricedEventType; phase: "1H" | "2H"; minute: number;
  stoppageMinute?: number; impact: number }
export interface MatchPlayerPrice { currentPrice: number; minuteReturns: MinuteReturn[]; events: PricedEvent[];
  onPitch: boolean; isFinal: boolean }
export interface MatchPricer { price(player: PricedPlayer, basePrice: number): MatchPlayerPrice }
/** Resolves the whole match once; price many players from it. */
export function createMatchPricer(match: Match, options: { clock: PricingClock; asOfMs?: number },
  config?: MatchPricingConfig): MatchPricer;
export function priceMatchPlayer(input: { match: Match; player: PricedPlayer; basePrice: number;
  clock: PricingClock; asOfMs?: number }, config?: MatchPricingConfig): MatchPlayerPrice;

// tests/support/matchPricingFixture.ts
export const REFERENCE_CONFIG: MatchPricingConfig; // literal copy of Task 1 values, except the spec's reference inputs:
// cards.firstHalfShare 0.5, cards.directRed 0.005, ST yellow 0.10, DF yellow 0.18
export function referenceMatch(overrides?: Partial<Match>): Match; // 4-3-3 against 4-3-3, both teamGoals 1.4
```

`REFERENCE_CONFIG` is a literal, so later tuning never changes these tests. In `referenceMatch`, the home striker `af-p-9` has rates 0.2 / 0.1 and the home centre-back `af-p-2` has 0.0225 / 0.033. The other nine starters share the rest equally, so that each team's `goalRate` adds up to 0.97 and `assistRate` to 0.70; shares then equal rates. All starters have a `grid`; bench entries have none.

**Rules the tests do not show on their own:**
- **Slots:** the match is an ordered list: 1 to 45, 45+1 onward, one `HT` slot, 46 to 90, 90+1 onward, cut at the clock. `HT` (minute 45) exists once the phase is `HT` or later. For an ended half the stoppage length is `match.stoppagePlayed`, or the average when absent. Every slot actually played (`clock.stoppageMinute` in the running half, `stoppagePlayed` in an ended one) is charged, without a cap. Only slots added after that length, to place a later event of an ended half, carry no drift; charging them would single out matches with a late event.
- **Within a slot:** take drift with the state before the slot, then goals, cards (yellow before red), and substitutions, then the clean-sheet value.
- **On pitch:** team events and drift count for `entry < slot <= exit`. The player's own events also count in the entry slot. The clean-sheet baseline is the value at the end of the entry slot (kickoff for starters).
- **Card timing:** `cards.firstHalfShare` splits the whole card expectation (yellow, direct red, and booked red), evenly by minute within each half.
- **Shares:** recalculate from the slot after each substitution or red card.
- **Goals:** `match.scoringTimeline`; only when it is undefined (an empty list means no goals), `GOAL` events of `match.events`, each paired with one unused `ASSIST` of the same team and minute.
- **Late minutes:** without `scoringTimeline`, an event at minute 91 to 95 without `extraMinute` is 90+1 to 90+5, because the current parser stores stoppage that way. With `scoringTimeline`, an event after 90 without `extraMinute` is extra time and is ignored.
- **Identity:** resolve every event name and id to a lineup entry first: an equal id wins, otherwise `doesIdentityMatchPlayer`, which refuses to match two different provider ids by name. Search only the event team's lineup and bench; without a `teamName`, search both. A `SUB` event is one `SUB_OUT` and one `SUB_IN`. A goal whose scorer is not found still has its team effects.
- **`asOfMs`** filters goals, cards, and substitutions alike.
- **Impact:** unclamped. A `CONCEDED` impact includes the clean-sheet value lost with it, measured from the end of the previous slot, so a second goal in the same slot costs only 2%. The assister gets `ASSIST` and `TEAM_GOAL` as two events. `SUB_IN` and `SUB_OUT` have impact 0.
- **Series:** with two full lineups every player gets a value for every slot, 0 before entry and for an unused or unlisted player. Without them, or before kickoff, `minuteReturns` is empty. `isFinal` means the player has left the pitch.
- **Missing rate:** a player absent from `pricingRates.players` uses `getPositionRates`.
- **Base price for all:** either lineup has fewer than 11 players, `usesDummyLineup`, `SCORE_ONLY`, or phase `PRE`.

- [ ] **Step 1: Write failing tests** with `REFERENCE_CONFIG`, base price 10,000, clock `FT`:

```ts
it("prices a goalless draw", () => { close(last("af-p-9"), -0.00795); close(last("af-p-2"), 0.0411956); });
it("prices own events", () => { /* a home goal by af-p-9 at 23': final -0.00795 + 0.08; impact 0.08 */ });
it("prices a late concession", () => { /* away goal 76': af-p-2 ends 0.0211956 */ });
it("removes the clean sheet when conceding", () => {
  /* away goal 40': af-p-2 ends -0.0238044; its CONCEDED impact, measured from the end of 39', is -0.0520163
     before that minute's drift */ });
it("finalizes the half-time clean sheet only at HT", () => {
  /* clock 1H 45: 2% part is worth 0.02 * exp(-1.4 * 0.02); at HT exactly 0.02; an away goal at 45+4 loses it */ });
it("charges stoppage per played minute", () => {
  /* stoppagePlayed.secondHalf 2 and 12: af-p-9 loses 0.0112 * 0.05 / 6 per minute, no change at the whistle */ });
it("charges live stoppage beyond the average", () => {
  /* clock 2H 90+8 and stoppagePlayed.secondHalf 8 both charge 8 slots; without stoppagePlayed, an away goal at
     90+8 in a finished match charges 6 */ });
it("keeps a minimum risk in first-half stoppage", () => {
  /* clock 1H 45+1, 45+3, 45+5: the 2% part is worth 0.0196301, 0.0198142, 0.0198142 */ });
it("splits all card expectation by half", () => {
  /* REFERENCE_CONFIG with firstHalfShare 0.35: af-p-9 card drift per minute 0.35 * 0.00325 / 45, then 0.65 * 0.00325 / 45;
     booked at 10': 0.35 * 0.006 / 45, then 0.65 * 0.006 / 45 */ });
it("orders stoppage events", () => { /* af-p-2 off at 45+1, away goal 45+4: return unchanged after 45+1 */ });
it("ignores a goal in the entry minute except the substitute's own", () => { /* SUB_IN 60, home goal 60 */ });
it("stops the price after a substitution", () => { /* isFinal true, onPitch false, constant values after exit */ });
it("prices a goal once for scorer and assister", () => {
  /* scorer +0.08, assister +0.04 + 0.01, other home players +0.01, away players -0.02 */ });
it("gives an own goal no scorer", () => { /* home side, isOwnGoal: home +0.01 each, away -0.02 each */ });
it("counts one yellow and one red at most", () => {
  /* YELLOW 20, YELLOW 60, RED 60: impacts -0.025 and -0.15 only; the same for YELLOW 20, RED 60 */ });
it("charges a booked player only the booked rate", () => { /* card drift per minute = 0.04 * 0.15 / 90 */ });
it("falls back to match.events", () => { /* no scoringTimeline: same prices as with the timeline */ });
it("separates namesakes by id", () => { /* "J. Silva" on both sides, goal with the home id */ });
it("keeps the base price without two full lineups", () => { /* away lineup of 10: 10000 for all, events [] */ });
it("ignores entries detected after asOfMs", () => {
  /* home goal by af-p-9 with detectedAt 2000: absent for asOfMs 1999, priced for 2000 and without asOfMs */ });
it("clamps at the limit", () => { /* five goals by af-p-9 from 1' to 5': value 0.3, price 13000 */ });
it("uses neutral rates without pricingRates", () => { /* same as teamGoals 1.4 with position rates */ });
it("keeps shares at 0.97 when a star comes on", () => {
  /* bench striker rate 0.9 for af-p-9: teammates' per-minute drift changes from the next slot, never at the slot */ });
```

- [ ] **Step 2: Run** `node --experimental-strip-types --test tests/matchPricing.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** the pricer. Match players by equal id, then with `findLineupEntryForPlayer` (pass `englishName ?? ""`), and events by the identity rule above. Round prices with `roundToTen` from `priceEngine.ts`.
- [ ] **Step 4: Run the test again.** Expected: PASS.
- [ ] **Step 5: Commit:** `경기 흐름에 따라 뛰는 선수 모두의 시세를 계산하는 새 시세 엔진 추가 (아직 화면과 주문에는 쓰지 않음)`

### Task 3: Red-card team effects

**Files:** Modify `src/lib/matchPricing.ts`; test `tests/matchPricing.test.ts`.

**Interfaces:** Consumes and keeps Task 2's signatures.

- [ ] **Step 1: Write failing tests** (away red at 30'; af-p-9 has 0.2 / 0.1; goal drift per full match, without cards):

```ts
it("raises the eleven-man team's drift from the next minute", () => { /* 0.0112 through 30', 0.04004 from 31' */ });
it("treats ten against ten as 0.87", () => { /* override the rates so one ordinary starter per side has 0 / 0 and the other
     eight share the rest; both lose that player, af-p-9 keeps 0.2 / 0.1: 0.0112 * 0.87 */ });
it("passes a sent-off teammate's share on", () => {
  /* both sides lose an ordinary starter: af-p-9 shares 0.218728 / 0.109890, drift 0.0118226 */ });
it("multiplies again for nine men", () => { /* two away reds: home teamGoals 1.4 * 1.45 ** 2, away 1.4 * 0.6 ** 2 */ });
it("revalues the clean sheet with the card", () => {
  /* af-p-2: OPPONENT_RED_CARD impact > 0 at 30' equals the clean-sheet change for opponentGoals 1.4 -> 0.84 */ });
it("applies a stoppage-time red to later stoppage minutes", () => { /* red 90+1, stoppagePlayed 5 */ });
it("keeps the sent-off player's earlier clean-sheet value", () => { /* home red for af-p-2: its return in that slot is the return without the card, -0.15 */ });
it("ignores cards for players who are not on the pitch", () => {
  /* red for a bench player, for a player replaced at 20', and for an unknown name: prices equal the match without it */ });
```

- [ ] **Step 2: Run the file.** Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Shares also recalculate without the player sent off. A second yellow counts as that player's red. Red cards of one slot apply together, so their order does not matter. The player sent off still takes that slot's drift and keeps the clean-sheet value the slot would have had without the card. `TEAM_RED_CARD` and `OPPONENT_RED_CARD` go to everyone else on the pitch; their impact is the clean-sheet change at the end of the slot, 0 outside DF and GK.
- [ ] **Step 4: Run the file.** Expected: PASS.
- [ ] **Step 5: Commit:** `퇴장으로 선수 수가 달라졌을 때 남은 시간의 기대 득점을 다시 계산하도록 보완`

### Task 4: Gate statistics and simulator

**Files:**
- Create: `scripts/pricing/gate.ts`
- Rewrite: `scripts/simulateBalance.ts`
- Modify: `README.md` (simulator description and command), `CLAUDE.md` (the same command line's comment)
- Test: `tests/pricingGate.test.ts`

**Interfaces produced:**

```ts
export interface TradeSample { matchId: string; value: number }
export type Verdict = "PASS" | "FAIL" | "INCONCLUSIVE";
export interface CheckResult { name: string; limit: number | null; samples: number; matches: number;
  mean: number; low: number; high: number; verdict: Verdict | null }
/** 95% percentile interval from 1,000 resamples of whole matches; the seed makes it repeatable. */
export function evaluateCheck(name: string, samples: readonly TradeSample[], limit: number | null, seed?: number): CheckResult;
export function formatChecks(results: readonly CheckResult[]): string; // Markdown table, percent with two decimals
export function createRng(seed: number): () => number; // moved from simulateBalance.ts
```

- [ ] **Step 1: Write failing tests:** interval inside the limit is `PASS`; wholly outside is `FAIL`; crossing is `INCONCLUSIVE`; no samples is `INCONCLUSIVE`; limit `null` gives verdict `null`, also with few or no samples; the same seed gives the same interval; samples from fewer than 30 matches are `INCONCLUSIVE`; 40 matches with 10 equal samples each give a wider interval than 400 matches with one sample each from the same values.
- [ ] **Step 2: Run** `node --experimental-strip-types --test tests/pricingGate.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `gate.ts`.** Resample per-match sums and counts, not single samples. Run the test. Expected: PASS.
- [ ] **Step 4: Rewrite the simulator.** Keep `--matches`, `--seeds`, `--seed`. Build `Match` objects and price them with `createMatchPricer`. The generated world: attack and defense log-normal spread 0.25; player rates log-normal spread 0.5, both with mean 1; home 1.5 and away 1.25 goals; goal timing (per played minute in stoppage), card rates, and red-card factors from the config; trailing teams score 10% more and leading teams 10% less; 3% own goals; 3 to 5 substitutions per team from 55' to 85'; stoppage 1 to 6 and 2 to 12 minutes; formations 4-3-3 and 4-2-3-1. Starters have a grid, bench entries have only a line, and ids are numeric (`af-p-<n>`). The pricer sees rates from 0, 5, 10, and 15 sampled earlier matches.
- [ ] **Step 5: Run** `node --experimental-strip-types scripts/simulateBalance.ts --matches=2000 --seeds=5`. It must finish within a minute, exit 0, and print for each data level: position means, substitutes, strong and weak teams, 44' to half-time, 90' to full time, eleven men after a red card, and the share of starters whose return ranges over more than 1% during the match. Strong and weak use the 1.8 ratio of Task 7, once on the true and once on the estimated `teamGoals`. Limits apply to the mean pooled over all seeds. Required at 15 matches: position and substitute means within +/-0.003, both windows within +/-0.002, red-card and strong-team rows within +/-0.01, at least 90% of starters moving over 1%. If a limit is missed, find the cause before going on; do not widen it.
- [ ] **Step 6: Update the spec's "Evidence so far" tables** with these results.
- [ ] **Step 7: Commit:** `실제 새 시세 규칙으로 공정한지 확인하는 시뮬레이터로 교체`

### Task 5: Season download

**Files:**
- Create: `scripts/pricing/seasonStore.ts`, `scripts/backtestPricing.ts` (command `collect`)
- Test: `tests/seasonStore.test.ts`

**Interfaces:**
- Consumes: `ApiFootballRawFixtureItem`, `RADAR_SUPPORTED_LEAGUES`.
- Produces:

```ts
export const BACKTEST_SEASONS = { tune: 2023, judge: [2024, 2025] } as const; // API season = start year
export interface SeasonStoreDeps { fetchImpl?: typeof fetch; rootDir?: string; apiKey: string; sleep?: (ms: number) => Promise<void> }
export async function collectSeason(leagueId: number, season: number, deps: SeasonStoreDeps):
  Promise<{ fixtures: number; calls: number }>;
export async function loadSeason(leagueId: number, season: number, rootDir?: string): Promise<ApiFootballRawFixtureItem[]>;
```

Files: `.cache/backtest/<leagueId>-<season>/list.json` and `batch-<n>.json` (20 fixtures each). Store only `fixture`, `league`, `teams`, `goals`, `score`, `events`, `lineups`, and per player id, position, minutes, goals, and assists, so 24 seasons fit on disk.

- [ ] **Step 1: Write failing tests** with a fake `fetchImpl` and a temporary folder: 45 finished fixtures make 1 list call and 3 batch calls; a second run makes 0 calls; a run that fails on batch 2 resumes with batch 2; a response with non-empty `errors` throws and stores nothing; remaining quota below 2,000 stops before the next call; a batch missing a requested fixture throws with its id; loading an incomplete season throws.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement** with a 30-second timeout, two retries for timeouts and 5xx, and at most 4 calls per second. Write each file to a temporary name, then rename it.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Get access.** If `API_FOOTBALL_KEY` is not set, ask the owner for the key through the environment's secret form (host `v3.football.api-sports.io`, header `x-apisports-key`), never in chat. With a network secret, set `API_FOOTBALL_KEY` to any 32-character placeholder.
- [ ] **Step 6: Check the plan with one league:** `node --experimental-strip-types scripts/backtestPricing.ts collect --league=39 --season=2023`. Expected: 380 fixtures, 20 calls. Read the values of `league.round` and add `round?: string` to the raw type. If the plan refuses the season, stop and tell the owner.
- [ ] **Step 7: Collect the rest** with `collect` (all eight leagues, three seasons; about 460 calls in total, over two days if the quota floor stops it). Expected: every season reports as complete.
- [ ] **Step 8: Commit** (code only): `지난 시즌 경기 기록을 한 번만 내려받아 검증에 쓰는 기능 추가`

### Task 6: Provider event parser

**Files:**
- Create: `src/lib/providers/apiFootballTimeline.ts`, `tests/fixtures/apiFootballEvents.json`
- Test: `tests/apiFootballTimeline.test.ts`

**Interfaces produced:**

```ts
export interface ParsedTimeline { scoringTimeline: ScoringEntry[]; events: ApiMatchEvent[]; /* cards and substitutions */
  regularScore: { home: number; away: number }; isSettled: boolean }
export function parseApiFootballTimeline(item: ApiFootballRawFixtureItem): ParsedTimeline;
```

- [ ] **Step 1: Look at real responses** from the tuning season before writing the parser: at least three each of own goals, substitutions, second yellows, cancelled goals, and stoppage events in both halves. Answer for each kind: which team does `team` name, who are `player` and `assist`, one event or two, where is the stoppage minute. Count over the whole season how often each answer holds.
- [ ] **Step 2: Save samples** of each kind in `tests/fixtures/apiFootballEvents.json`: the real structure and values of `type`, `detail`, `comments`, and `time`, with invented names and ids.
- [ ] **Step 3: Write failing tests** on those samples: own-goal side agrees with the score; the assist belongs to its goal; 45+4 keeps `minute: 45, extraMinute: 4`; 90+9 stays 90+9; `elapsed` above 90 without `extra` and shootout kicks are left out; missed penalties are left out; a reversed substitution (bench player leaving) is swapped; a cancelled goal is absent; score 2-1 with two goal events gives `isSettled: false`; the entry id stays the same when an earlier goal is removed.
- [ ] **Step 4: Run.** Expected: FAIL. **Step 5: Implement.** An own goal's side is the opponent of the lineup that contains the player; if the player is in neither lineup, use the reading of `team` found in Step 1. `regularScore` is `score.fulltime`, else `goals`.
- [ ] **Step 6: Run.** Expected: PASS. Then parse the whole tuning season: at least 98% of fixtures must be settled. Below that, inspect ten failures and fix the parser before going on.
- [ ] **Step 7: Check `fixture.status.extra`** with one call for a live fixture, if any supported match is live. Otherwise note in `STATUS.md` that phase 4 must check it.
- [ ] **Step 8: Correct the spec** where it states these API facts as open.
- [ ] **Step 9: Commit:** `자책골, 추가시간, 경고 누적을 실제 API 응답대로 읽는 기능 추가`

### Task 7: Walk-forward replay

**Files:**
- Create: `scripts/pricing/replay.ts`
- Test: `tests/pricingReplay.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 6, `normalizeApiFootballFixture`. Its result supplies lineups and positions; replace its `events` and both scores, and set `scoringTimeline`, from `parseApiFootballTimeline`.
- Produces:

```ts
export type CheckId = "hold-ST" | "hold-AM" | "hold-CM" | "hold-DF-GK" | "substitutes"
  | "44-HT-back" | "44-HT-front" | "73-77-back" | "73-77-front" | "90-FT-back" | "90-FT-front"
  | "after-opponent-red" | "buy-below-minus-10" | "hold-above-plus-10"
  | "strong-attack" | "strong-defense" | "weak-attack" | "weak-defense" | "expected-over-0.5" | "booked";
export interface ReplayResult {
  main: Record<CheckId, TradeSample[]>;   // both teams have at least 10 earlier matches
  early: Record<CheckId, TradeSample[]>;  // the rest
  neutral: Record<CheckId, TradeSample[]>; // all matches again with pricingRates removed
  feel: { startersMovingOver1Pct: number; medianAttackerReturn: number; attackersAboveBase: number };
  replayed: number; skipped: Record<"lineup" | "unsettled" | "not-regular", number>;
}
export function replaySeason(fixtures: readonly ApiFootballRawFixtureItem[], config?: MatchPricingConfig): ReplayResult;
```

**Definitions** (all trades are `(sell - buy) / buy`; the sale is at full time or the player's final price):
- Only regular-season rounds count, by the `league.round` values seen in Task 5. Play-offs go to `not-regular` and add nothing to the totals.
- Checks by position use starters only, because substitutes have no real detailed position.
- `back` is DF and GK, `front` is the rest. The windows run between slot ends, for players on the pitch at the buy.
- `substitutes`: bought at the end of the entry slot. `booked`: at the end of the yellow-card slot.
- `after-opponent-red`: bought at the end of the slot of the match's first red card. A match where both teams get their first red card in the same slot gives no sample.
- `buy-below-minus-10` and `hold-above-plus-10`: players on the pitch at 30', half-time, or 60' with a return of at most -0.10 or at least +0.10.
- Strong: own `teamGoals` at least 1.8 times the opponent's; weak: the reverse. Attack is ST and AM, defense is DF and GK. `expected-over-0.5`: `teamGoals x goalShare` at kickoff above 0.5.

- [ ] **Step 1: Write failing tests** on small built seasons: a match's rates do not change when its own result or any later match changes; a match that kicked off less than 3 hours earlier is not counted yet; totals reset for a new season; a player's goals for a former club still count; a lineup of 10, an unsettled score, and a play-off are skipped and counted; two first red cards in one slot give no `after-opponent-red` sample; a hand-made match with one goal, one red card, and one substitute produces the expected samples for each check.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement.** One `createMatchPricer` per match. **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Compare the season sources** for Premier League 2023: goals, assists, and minutes summed from fixtures against `fetchLeaguePlayersPage` (about 40 calls). Report the share of players who differ and the total difference. If total goals differ by over 1% or assists or minutes by over 5%, tell the owner before phase 3 relies on `/players`.
- [ ] **Step 6: Commit:** `지난 경기를 당시까지의 기록만으로 다시 계산해 매매 결과를 모으는 기능 추가`

### Task 8: Tuning on the oldest season

**Files:**
- Modify: `scripts/backtestPricing.ts` (commands `tune` and `check`), `src/lib/matchPricingConfig.ts`, the spec's starting values
- Test: `tests/pricingTuning.test.ts` for `scripts/pricing/tune.ts` (create)

**Interfaces produced:** `export function estimateConfig(seasons: readonly ApiFootballRawFixtureItem[][], start: MatchPricingConfig): MatchPricingConfig`

Estimate in this order, each step with the values already found:

1. **Goals and assists per 90 minutes:** `positionRates` from starters with a grid (or GK) only, `benchRates` from substitutes by line. Also the four `goalTiming` shares and `playerShareOfGoals`.
2. **Cards:** `cards.firstHalfShare` is the first-half share of yellow cards. Every other card value is events divided by exposure, where exposure is the sum of the card-timing weights of the minutes played in that state, the same weights the pricer charges. Stoppage cards count in the events and in their half's share. Yellow rates follow the starter and substitute split of step 1; the two red rates pool all players. First yellows and direct reds use unbooked minutes; `bookedRed` is reds after a yellow over booked minutes, never over booked players.
3. **`shrinkage.team`** from 2, 3, 5, 8, 12, 20: highest Poisson log-likelihood of each team's goals given walk-forward `teamGoals`.
4. **`redCard`:** goals from the slot after the first red card until the second one or full time, divided by the sum over the same matches of walk-forward `teamGoals` times the `goalTiming` share left in that span. Weak teams get more red cards, so a league average must not be the divisor.
5. **`shrinkage.player`** from 4, 8, 12, 16, 24, 32, 48, 64: highest sum of two Poisson log-likelihoods, for each player's goals and assists. The expectation is the sum over on-pitch slots of `teamGoals x share(slot) x goalShare`, and the same with `assistShare`.

Matches where either team has fewer than 10 earlier matches are left out of steps 3 to 5.

- **Never tuned:** event weights, clean-sheet values, the price limit, and average stoppage lengths.

- [ ] **Step 1: Write failing tests:** on a synthetic season generated with known goal timing and position rates, `estimateConfig` recovers each within 10%; giving weak teams three times as many red cards still recovers the `redCard` factors within 10%; booking 35% of players at 20' and 65% at 60' recovers `bookedRed` within 10%; substitutes with an invented `ST` position do not change `positionRates.ST`; weights, clean-sheet values, limit, and stoppage lengths are unchanged; goal timing adds up to 1.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement. Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Run** `backtestPricing.ts tune`; it reads season 2023 only. Copy the printed values, rounded to three significant digits, into `MATCH_PRICING_CONFIG` with a comment naming the season and league set.
- [ ] **Step 6: Run** `backtestPricing.ts check`, which prints the gate table for season 2023, and rerun the simulator. If a check fails here, look for a defect in the parser, replay, or pricer first. A change to the rules themselves goes back to the owner.
- [ ] **Step 7: Commit:** `가장 오래된 시즌의 실제 경기 기록에 맞춰 시세 기준값 조정`

### Task 9: Final judgement

**Files:**
- Modify: `scripts/backtestPricing.ts` (command `judge`)
- Create: `docs/PRICING_BACKTEST.md` (written by the command)
- Test: `tests/pricingJudge.test.ts`

Limits: `hold-*` and `substitutes` 0.003; the six window checks 0.002; all others 0.01.

- [ ] **Step 1: Write failing tests:** any `FAIL` gives exit code 1; otherwise any `INCONCLUSIVE` gives 2; all `PASS` gives 0; `judge` refuses to run when the report exists; the report holds only totals and no player, team, or match names.
- [ ] **Step 2: Run.** Expected: FAIL. **Step 3: Implement. Step 4: Run.** Expected: PASS. **Step 5: Commit the command** before using it: `최신 두 시즌으로 새 시세가 공정한지 한 번만 판정하는 기능 추가`
- [ ] **Step 6: Run** `backtestPricing.ts judge` **once** on seasons 2024 and 2025. The report lists the config, replayed and skipped matches, the main table, early-season and neutral tables without verdicts, and the feel numbers. Over 2% skipped matches, play-offs not counted, stops the judgement before any result is shown.
- [ ] **Step 7: Commit the report**, whatever it says: `실제 두 시즌 경기로 확인한 새 시세 검증 결과 기록`
- [ ] **Step 8: Stop and report to the owner:** each check with its numbers, and one recommendation. `FAIL`: v3 does not go live, and the owner decides the next step. `INCONCLUSIVE`: the owner decides. `PASS`: write the plan for phases 3 and 4. Never change the config after seeing this result and judge the same seasons again.
