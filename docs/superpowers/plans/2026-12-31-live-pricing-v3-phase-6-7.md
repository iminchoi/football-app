# Live Pricing v3, Phases 6 and 7 (Faster Refresh, Live Check) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A running match is at most about 20 seconds old on every screen, within the 7,500 daily API calls, and one real match day shows with numbers that prices, orders, and calls behave as designed.

**Architecture:** A date list and the details in it get separate ages. The list is requested every 5 minutes; between two lists only the details of matches that can change are requested by id. The number of remaining calls, which the provider sends with every answer, sets the pace. The browser polls every 20 seconds. One small table, `api_provider_quotas`.

**Tech stack:** unchanged. **Spec:** [live pricing v3 design](../specs/2026-12-28-live-pricing-v3-design.md), section Freshness.

## Global Constraints

- Prices, the pricing config, and the backtest reports do not change.
- No new package, no schema change except decision 4, no write to the production database from a check.
- A request may only make data newer: the rules of phase 4 (older answers never win, facts continue under a lock, halts start once) hold on every new path.
- Tests first; each key condition is broken once in a copy outside the repository.

## Current behavior

While a match runs, the date list expires after 35 seconds. Each refresh costs one call for the list and one for each 20 details, so 206 calls per hour with one group, and data is up to 35 seconds old on the server and 95 seconds in the browser, which polls every 60 seconds. Every refresh rewrites the whole list row in the database.

## Decisions

| # | Question | Decision |
| :-- | :-- | :-- |
| 1 | Which matches are requested between two lists | `LIVE` ones that are not interrupted and kicked off at most 6 hours ago, so that a match stuck in the feed ends; and `UPCOMING` ones whose kickoff is at most 60 seconds away and at most 4 hours ago, unless their provider status is `TBD`, `PST`, `CANC`, or `ABD`. Extra time and shootouts are included, because the score goes on. The 5-minute list notices when an excluded match starts or goes on |
| 2 | Interval on the server | 18 seconds, a little less than the browser's 20, counted from the moment the request was sent. With 20 on both sides, a poll that arrives a moment early gets the old answer, and the real pace becomes 40 seconds. At most 200 calls per hour for each group of 20, and 12 for the list |
| 3 | Pace when few calls are left | Below 1,500: 35 seconds. Below 500: 60 seconds, and orders are refused as today, now also when the answer to the order's own request brings the news. At 0, nothing is requested until the next UTC day. Unknown counts as enough |
| 4 | Sharing the number of remaining calls between instances | One database row, `api_provider_quotas` (`scripts/migrations/2026-12-31-api-quota.sql`), approved by the owner and applied on 2026-12-31. The newest report wins. It is read at most every 10 seconds and only helps: without storage, each instance uses the number of its own last answer |
| 5 | Database writes | As today, a refresh stores the detail rows and puts them into the stored list, now in one write for all of them. Every reader of the list (orders, notifications, kickoff rates, other instances) keeps seeing the newest details without a change. The list keeps its own age |
| 6 | Previous day after midnight | Its list is requested again only while one of its matches is due or a finished one lacks its detail. A match postponed or interrupted before midnight that goes on after it is missed; accepted |
| 7 | The provider refuses (429) or does not answer | Known data stays and is marked `staleFallback`, also when only the details fail. After a 429, lists and details pause for 60 seconds when calls are left for the day (300 per minute), else for 5 minutes, and the remaining batches are not sent. Orders still try once and are refused without fresh data |
| 8 | Browser | Polls every 20 seconds while a match is live, or from 60 seconds before to 4 hours after a kickoff, and the tab is visible; at once when the tab becomes visible again after 20 seconds or more. One request at a time. An answer without real matches (network error, `*_FALLBACK`) never replaces real matches on the screen. League rankings stay at 60 seconds |
| 9 | Several instances refresh the same match at the same time | Accepted: writes take a lock and older data never wins. A lease is added only if phase 7 shows a need |

## File Map

| File | Responsibility |
| :-- | :-- |
| `src/lib/providers/refreshPlan.ts` (new) | Pure rules: which matches are due, the interval for the remaining calls, whether a list has to be requested |
| `src/lib/providers/ApiFootballProvider.ts` | List and details with separate ages; pause after a 429; the floor for orders |
| `src/lib/repositories/fixtureCacheRepository.ts` | Several details into their stored lists in one write |
| `src/lib/matches/loadMatchesForDate.ts` | Previous day only while something is due |
| `src/lib/orders/orderPriceVerifier.ts` | No request for a match past regular time |
| `src/lib/matchSync.ts`, `src/lib/leagues.ts`, `src/components/HomeClient.tsx`, `src/store/slices/marketSlice.ts` | Two poll intervals, return to a visible tab, real matches stay |
| `scripts/measureLiveDay.ts` (new), `docs/LIVE_DAY_REPORT.md` (new) | Measurement and its result |

## Tasks

### Task 23: Refresh by id

- [x] Failing tests for `refreshPlan.ts`: every row of decisions 1, 3, and 6 at each edge (60 seconds before kickoff, 4 and 6 hours after, 1,500, 500, and 0 calls, each excluded status); a list with nothing due; a finished list.
- [x] Failing provider tests with a fake clock and a fake API that records every request: within 5 minutes only `/fixtures?ids=` with the due matches, 20 per call; the list again after 5 minutes; a kickoff, half-time, and full time seen without a list request; a finished match is not requested again; 25 due matches make two calls; two requests at the same time share one refresh; the interval starts when the request is sent, also with a 3-second answer; `staleWhileRevalidateMs` returns at once when only details are due.
- [x] Failing tests for two instances with one storage: details that one stored reach the other from its living memory without a call; an older list row does not take back a newer detail; the stored list shows a refreshed detail to the notification, rates, and order readers; an instance without storage still works.
- [x] Failing tests for failures: timeout, 429 with and without calls left (pause of 60 seconds or 5 minutes, second batch not sent), 0 calls, a batch without one of the ids, no key; each marks `staleFallback`.
- [x] Failing tests for orders: the first order of a new instance is refused when its own answer reports fewer than 500 calls; a match past regular time makes no request.
- [x] Implement; the existing tests of the provider keep their assertions except for the numbers of the pace.
- [x] Broken-condition check, all checks, documents, commit, push, QA.

### Task 24: Poll every 20 seconds

- [x] Failing tests: the poll rule as a pure function (visible, live or near kickoff, age of the last request); real matches, prices, and their source stay after a network error, a 500, and a `MOCK_FALLBACK` answer, and demo matches still give way to real ones; league polling stays at 60 seconds.
- [x] Implement in `HomeClient.tsx` with the pattern of the league page.
- [x] Measure the first answer and a poll for a day with 9 and with 45 matches: size, compressed size, time in the store. If a compressed poll is over 100 kB or the store needs more than 50 ms on this computer, note it for phase 7. Result: 9 matches (8 live) 150 kB, 15 kB compressed, 18 ms; 45 matches (40 live) 756 kB, 71 kB compressed, 87 ms, because every poll prices all running matches again.
- [x] Browser check at 375x812 and 1440x900 with a replayed match: goal, halt, half-time; no console errors.
- [x] Broken-condition check, all checks, documents, commit, push, QA.

### Task 25: One real match day (phase 7)

- [x] `scripts/measureLiveDay.ts`: polls a running app like a browser, prices the players with the store code, orders at the shown price with throwaway demo users, and writes one line for each poll. It runs only against `localhost` and stops unless the server answers an order request without a login, which only an app without a login provider does; so it never writes into the production database. Tests for its pure parts (summary, matching a goal to its price change).
- [x] Run it against a local server with the real feed and without a database, for the live matches of one evening. Result: 105 minutes, 8 matches, 3,372 orders.
- [x] `docs/LIVE_DAY_REPORT.md`: calls per hour, response size, time from the first sight of a goal in the score to the settled price, time spent settling, rates of `409`, `422`, and `503` by reason, and every price difference between screen and order. It states that rates are neutral without a database. Targets: no price difference without a change of minute or event between the two; under 2% of orders refused with `503`; at most 250 calls per hour with up to 20 matches. All met.
- [x] Findings become fixes with a test, or an entry under Known Issues with its numbers. Result: no finding in the app.

## Not covered

- Supabase, several server instances, and Vercel need the deployment.
- A separate endpoint with only the running matches, and a lease between instances: only if the numbers ask for them.

## Rollback

Each task can be reverted on its own; the code also works without the table of decision 4, and stored rows keep their format.
