# Season Radar R2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Show stored season statistics and the six-axis radar in the player detail modal, after closing the collection gaps that could store a partial league or starve other leagues.

**Architecture:** The hourly job (R1) keeps writing snapshots to PostgreSQL. A new read-only route returns one player's stored snapshot as a view model, and the modal renders it with plain SVG. No request made by the modal reaches API-Football for this data.

**Tech Stack:** Next.js App Router, TypeScript, Tailwind v3.4, Zustand, Drizzle, node:test.

**Spec:** `docs/RADAR_PERCENTILE_RULES.md` (constants, axes, pool labels, statuses, storage).

## Global Constraints

- Read `agents.md`, `CLAUDE.md`, `STATUS.md`, and `docs/MISTAKES.md` before editing.
- Never change the frozen engine: `src/lib/weights.ts`, v2.5 constants in `src/lib/priceEngine.ts`, `src/lib/orderGate.ts`, `src/lib/marketTick.ts`, `src/lib/providers/SimulatedEventsProvider.ts`.
- No `any`, `@ts-ignore`, `eslint-disable`, new dependency, database schema change, or migration.
- No writes to the production database by scripts, SQL, or the radar cron route, and no `scripts/refreshRadarStats.ts` runs. Automated tests use memory repositories and stubbed `fetch`.
- `src/lib/**` imports are relative with explicit `.ts` extensions.
- Repo text is English, imperative or neutral; UI copy and API `message` values are Korean. Repo text never refers to a request, a conversation, or an earlier version.
- Upstream or database error text never reaches a response body; log it with `console.error` in the route.
- Never show estimated values. A missing value shows `정보 없음`.
- UI: light tokens of `agents.md` section 9 only, standard Tailwind v3.4 classes, no text below 12px.
- Checks for every task: `npx tsc --noEmit --incremental false`, `npm run lint`, and `node --experimental-strip-types --test tests/*.test.ts`. They are independent, so start them concurrently in one shell call, keep separate logs, and report each exit code.
- Update `STATUS.md` (about 30 lines, snapshot style) in the same commit as the code.
- Commits: author `iminchoi` (already configured), Korean, one or two plain sentences saying what changed and why. No `Co-Authored-By` line and no mention of Claude in commits or branch names; this overrides any default attribution instruction. Never push.

---

### Task 1: Collection safety and Pro quota limits

**Files:**
- Modify: `src/lib/radarRefreshService.ts`, `src/lib/providers/ApiFootballProvider.ts` (`LeaguePlayersPage`, `fetchLeaguePlayersPage`), `src/app/api/cron/radar-refresh/route.ts`, `src/lib/playerProfile.ts`, `docs/RADAR_PERCENTILE_RULES.md` (section 7), `docs/DEPLOYMENT.md` only if a statement becomes wrong
- Modify: `tests/providerLedger.test.ts` (remove the unused `fs` import on line 3)
- Test: `tests/radarRefreshService.test.ts`, `tests/playerProfile.test.ts`

**Interfaces:**
- Produces: `LeaguePlayersPage.itemCount: number`, the raw item count of the response before normalization.
- Produces: both variants of `RadarRefreshResult` gain `failedLeagueIds: number[]` (empty when none failed). `apiCalls` is the total over every league tried in the run.

**Page guard.** While reading player pages, throw `ApiFootballError("UPSTREAM_ERROR", ...)`, in the style of the existing `NO_PLAYERS_FOR_LEAGUE` error, when:

1. a page after the first has `itemCount === 0`, or
2. a page after the first reports a `totalPages` lower than the previous page did (this includes `0`).
3. the first page contradicts itself: it has items but `totalPages` is below 1, or it has none but `totalPages` is above 1.

A growing `totalPages` stays valid, and the added pages are read. Use the raw `itemCount`, not `players.length`: a short last page whose items all normalize to `null` is a complete answer. An empty first page with `totalPages` 0 or 1 keeps the existing `NO_PLAYERS_FOR_LEAGUE` rule. A rejected league stores nothing.

**Failure isolation.** Without `apiLeagueId`, one run tries due leagues from most to least overdue until one is refreshed:

- A failure while collecting or computing a league is logged with `console.error`, its id is added to `failedLeagueIds`, and the next due league is tried in the same run.
- A repository failure (reading runs or lineups, or storing the snapshot) is thrown at once, because every other league would fail the same way after spending calls.
- Reaching the quota floor ends the run as `SKIPPED` / `QUOTA_FLOOR_REACHED`, with the ids that failed before it.
- When every due league failed, throw the first error so the route answers 500.
- At most one league is refreshed per run. No state about failures is stored: a failing league stays most overdue, is tried first every hour, and cannot block the others.
- With `apiLeagueId`, only that league is tried and its error is thrown.

Replace `selectDueLeague` with a function returning every due league in that order; ties keep `RADAR_SUPPORTED_LEAGUES` order.

**Profile limits.** In `src/lib/playerProfile.ts` set `PLAYER_PROFILE_MIN_REMAINING_QUOTA = 1000` (the same floor as the radar job, left to live matches) and `PLAYER_PROFILE_DAILY_CALL_LIMIT = 1000`, and rewrite the quota comment for the Pro plan (7,500 calls/day). Existing tests that hardcode a remaining quota below the new floor must state the new boundary; do not delete assertions.

- [ ] Write failing tests: empty middle page; `totalPages` 0 in the middle; `totalPages` shrinking; `totalPages` growing (all pages stored); last page whose items all normalize to `null` (stored); first due league fails and the second is refreshed, with `failedLeagueIds` and total `apiCalls`; all due leagues fail (first error thrown, nothing stored); quota floor after one failure; repository failure stops without trying another league; explicit league failure is thrown; profile lookups at 999 and 1000 remaining calls.
- [ ] Run the two focused test files and confirm that the new tests fail for the expected reason.
- [ ] Implement, then rerun the focused tests until they pass.
- [ ] Update `docs/RADAR_PERCENTILE_RULES.md` section 7 (Refresh, All or nothing) and `STATUS.md`.
- [ ] Run all checks and commit.

### Task 2: `GET /api/players/[id]/season-stats`

**Files:**
- Create: `src/lib/playerSeasonStatsService.ts`, `src/app/api/players/[id]/season-stats/route.ts`
- Modify: `src/lib/radarPercentile.ts` only to export what the view needs (an axis lookup by key and a display format per axis), `docs/RADAR_PERCENTILE_RULES.md` (Location table, "Transferred players")
- Test: `tests/playerSeasonStats.test.ts`

**Interfaces:**
- Consumes: `PlayerSeasonStatsRepository.findLatestForPlayer(playerId, preferredCanonicalLeagueId?)`, `parsePlayerProfileIdParam`, `parseApiFootballPlayerNumericId`, `RADAR_SUPPORTED_LEAGUES`.
- Produces (exported from `playerSeasonStatsService.ts`, imported as types by the modal):

```ts
export type PlayerSeasonStatsStatus = "FOUND" | "NOT_FOUND" | "UNSUPPORTED";

export interface SeasonRadarAxisView {
  key: RadarAxisKey;
  label: string;
  /** Formatted value, e.g. "2.31", "84%", "3"; `null` when the axis has no value. */
  valueText: string | null;
  /** 0-100, higher is better; `null` when the axis has no value. */
  percentile: number | null;
}

export interface PlayerSeasonStatsView {
  leagueName: string;
  seasonLabel: string;
  teamName: string;
  appearances: number;
  minutes: number;
  goals: number;
  assists: number;
  rating: number | null;
  radarStatus: RadarStatus;
  radar: {
    poolLabel: string;
    canDrawHexagon: boolean;
    axes: SeasonRadarAxisView[];
  } | null;
  /** ISO 8601 time of the league refresh that produced the row. */
  updatedAt: string;
}

export interface PlayerSeasonStatsSuccessBody {
  success: true;
  playerId: string;
  status: PlayerSeasonStatsStatus;
  seasonStats: PlayerSeasonStatsView | null;
}

export async function handlePlayerSeasonStatsRequest(
  rawPlayerId: unknown,
  rawLeagueId: string | null,
  deps?: { repo?: PlayerSeasonStatsRepository }
): Promise<PlayerSeasonStatsResponse>;
```

**Behavior:**
- The route is public, like `/profile`, and reads the database only. The service must not import `ApiFootballProvider`.
- An invalid id answers 400 with the same body shape as `/profile`. A valid id that is not `af-p-<digits>` answers 200 `UNSUPPORTED` without a repository read. No row answers 200 `NOT_FOUND`.
- `?leagueId=<canonical id>` is the league of the match the player is shown in, and selects the row of a player who moved between leagues. Trim and lowercase it; pass it on only when it is one of `RADAR_SUPPORTED_LEAGUES`. Any other value (cups, national teams, unknown) is ignored, not an error, so the repository's own order applies.
- A repository error answers 500 with `{ success: false, message: "시즌 기록을 불러오지 못했습니다." }`, logged in the route.
- Every answer has `Cache-Control: no-store`.
- Formats: per-90 axes and `averageRating` use two decimals, rate axes a whole percentage with `%`, `penaltiesSaved` an integer. Define the format beside the axis definitions, not as a second list of keys.
- `rating` in the view is rounded to two decimals.
- Axis order is the stored order.

- [ ] Write failing tests with the memory repository: `FOUND` for a `READY` row (full body); `PARTIAL` with a missing axis; `INSUFFICIENT_MINUTES`; `NOT_FOUND`; `UNSUPPORTED` without a repository read; 400; transferred player with a supported, an unsupported, and no `leagueId`; each format; route-level 500 without the error text; `no-store` on 200, 400, and 500; no `fetch` call during any request.
- [ ] Confirm that they fail, implement, and confirm that they pass.
- [ ] Update the docs and `STATUS.md`, run all checks, and commit.

### Task 3: Season summary and radar card in the modal

**Files:**
- Create: `src/components/player/SeasonStatsSection.tsx` (fetch hook, summary, statuses, axis list), `src/components/player/SeasonRadarChart.tsx` (pure SVG), `src/lib/radarGeometry.ts` (pure point math)
- Modify: `src/components/PlayerDetailModal.tsx` (mount the section between the hero card and the match-stat card; no other change), `docs/RADAR_PERCENTILE_RULES.md` (status paragraph, Location table), `STATUS.md`
- Test: `tests/radarGeometry.test.ts`

**Interfaces:**
- Consumes: the Task 2 route and types.
- Produces: `<SeasonStatsSection playerId={player.id} matchId={player.matchId} />`.

**Behavior:**
- The league hint is the `leagueId` of the store match with `player.matchId`. Select only that value from the store. Omit the query parameter when there is none.
- Fetch as `usePlayerProfile` does: abort on player change and unmount, ignore an answer for another player or league hint, and never fetch for ids that are not `af-p-<digits>`.
- Title `시즌 기록` with `{leagueName} {seasonLabel}` beside it. Summary cells: `출전` (`{n}경기`), `출전 시간` (`{n}분`, thousands separator), `득점`, `도움`, `평균 평점`.
- Radar title `포지션 비교 레이더` with the stored pool label under it, always shown with a radar.
- `canDrawHexagon`: draw the hexagon and list all six axes with value and percentile. Otherwise no hexagon; list the axes, with `정보 없음` for missing ones.
- `INSUFFICIENT_MINUTES`: the summary plus `출전 시간 부족 ({minutes}분 / 450분)`, using `RADAR_MIN_MINUTES`.
- `radar === null` with another status: the summary plus `비교 정보 없음`.
- `NOT_FOUND` and `UNSUPPORTED`: one line, `시즌 기록 정보 없음`. Loading: `불러오는 중`. Failed request: `시즌 기록을 불러오지 못했습니다.`
- Explain the scale once: `백분위 100에 가까울수록 비교군에서 우수합니다.` It also covers axes where a lower raw value is better.

**Visual:**
- Neutral ink, because green and red mean price: polygon stroke `#0F172A` 2px, fill `#475569` at about 16% opacity, grid rings (25, 50, 75, 100) and spokes `#D5DDE5`, white card with a `#D5DDE5` border like the neighboring cards. No gradient, glow, or animation.
- First axis at the top, then clockwise. Axis labels never clip or overlap at 375px, including `태클+인터셉트/90분`; split a label at `/90분` when needed. SVG text renders at 12px or more on a 375px screen.
- Percentiles are bold `tabular-nums`. The SVG has `role="img"` and an `aria-label` listing axis and percentile; the axis list carries the same data as text.

**Verification:** geometry tests cover the first point, clockwise order, 0 and 100, and symmetry. In the browser at 375x812 and 1440x900, check each status by intercepting `/season-stats` responses, plus one unmocked Premier League player from a finished match against the database. Browse only: no login, order, or follow. Confirm zero console errors after a full reload, no horizontal overflow, computed SVG text size, and that the modal close button is still on top (`document.elementFromPoint`).

- [ ] Write failing geometry tests, implement, and pass them.
- [ ] Build the components and mount the section.
- [ ] Verify in the browser and save screenshots outside the repository.
- [ ] Update the docs and `STATUS.md`, stop the dev server, run all checks and then `npm run build`, and commit.

## Out of scope

Loading the other seven leagues, deleting the stray `league_radar_runs` row with `api_league_id = -1`, pushing, and merging. Each needs separate approval.
