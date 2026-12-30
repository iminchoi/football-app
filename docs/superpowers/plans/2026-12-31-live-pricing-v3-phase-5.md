# Live Pricing v3, Phase 5 (Switch) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Real matches are priced by `src/lib/matchPricing.ts` everywhere: on screen, in orders, in past matches, and in league rankings.

**Architecture:** One new module, `src/lib/matchMarket.ts`, turns a `Match` into player prices. Every consumer calls it, so no consumer decides on its own which goals, which minute, or which side counts. Task 21 adds the module and the data it needs without changing a price. Task 22 moves every consumer in one commit.

**Tech Stack:** TypeScript, `node:test`, Next.js, Zustand, Drizzle. No new dependency and no database change.

**Spec:** `docs/superpowers/specs/2026-12-28-live-pricing-v3-design.md`

## Global Constraints

- The numbers in `matchPricingConfig.ts` and the pricing rules in `matchPricing.ts` do not change; the fairness proof belongs to them.
- `docs/PRICING_BACKTEST.md` and `docs/PRICING_BACKTEST_EXTRA.md` are not edited, and `judge` and `judge-extra` are not run.
- Demo matches (not `isApiBackedMatch`) keep the old engine and keep working without `DATABASE_URL` and API keys.
- A real match never shows an invented price, candle wick, past day, or trading volume.
- A missing value is never read as a normal one: unknown rates are not neutral rates, and unknown facts are not a goalless match.
- `resolvePlayerQuote` stays the only quote entry point for screens and orders.
- Imports inside `src/lib`, `scripts`, and `tests` are relative with a `.ts` extension. No `any`, no `@ts-ignore`, no `eslint-disable`. Repository text is English, user-facing text Korean.
- Each task checks its code against `docs/MISTAKES.md` and ends with a clean type check and lint, all tests passing, an updated `STATUS.md`, and one commit with a plain Korean message, pushed. An independent read-only QA follows; the next task starts after its approval.

## Review Focus

1. **Client and server price the same moment differently.** Both must take goals, clock, rates, side, and final state from `createMatchMarket`. Pinned by the agreement test.
2. **A price known in advance can be bought:** a goal before it is priced, a live match without lineups, a player already substituted, extra time.
3. **A gap in the data moves a price:** facts missing, rates unreadable, match interrupted. The last price must stay, not the base price.
4. **An old localStorage entry or a demo event** reaches a real match.
5. **375 px width** with the new labels.

## How a real match is priced

`createMatchMarket(match, { nowMs, asOfMs?, clock? })` returns `null` when the match cannot be priced now; the caller then keeps the price it has. The first row that applies counts.

| Match | Goals and cards | Clock | Result |
| :-- | :-- | :-- | :-- |
| Not started | - | `PRE` | base price |
| Fewer than two full lineups | - | any | base price |
| Rates could not be read (`areRatesUnknown`) | - | - | `null` |
| Live or interrupted, without `pricingFacts` | - | - | `null` |
| Live, waiting for a goal (`득점 확인 중`) | facts | facts, standing still | priced |
| Interrupted or abandoned after kickoff | facts | facts, standing still | priced, orders refused |
| Extra time or shootout | facts | facts: `FT`, or the last clock while the regular-time score is missing | priced, market closed |
| Live | facts | facts, moved on by the data age | priced |
| Finished, with `pricingFacts` | facts | facts: `FT`, or the last settled clock of a match that never got a final response | priced |
| Finished, stored without facts | `match.events` | `FT` | priced |

**Clock.** The facts clock moves on by whole minutes since the data was true (`dataAtMs` on the client, `detailFetchedAtMs` on the server), up to 45 or 90. It moves only while `rawStatus` equals its phase (`1H` or `2H`), it has no stoppage minute, the age is known, and the score is settled. So half-time, stoppage time, interruptions, and waiting scores stand still on both sides. League rankings and past views pass their own clock, with half-time and stoppage time.

**Facts stay.** A date list can be newer than the last detail and carry no facts. When the client merges such a row into a match with facts, it keeps the facts, `stoppagePlayed`, and rates, so the price stays where it was. The server never mixes them: an order needs a fresh detail.

**One match per player.** A player listed in two matches of a day follows one of them on both sides: the running one, else the player's own `matchId`, else the first one. National-team matches price their players too, although they do not rebind `matchId`.

**Side.** An id on the lineup decides. Otherwise the player's club, or national team, decides which side is searched by name. Only a player whose team does not play in this match is searched on both sides, because a transferred `p-*` player keeps the old club in the catalog.

**Final state.** `closePrice` is set at full time. `isPriceFinal` is true once the player has left the pitch: `validateTradeOrder` then refuses every purchase and allows every sale, also at the floor.

**Halt.** The server decides (`haltedAtMs`). The client gets `haltAgeMs` while it is under 30 seconds and reckons the time on its own clock. The verifier ignores the client's `lastMajorEventAt` for a real match, because a fast device clock could only lengthen the halt.

## Decisions

| # | Question | Decision |
| :-- | :-- | :-- |
| 1 | `INT`, `SUSP`, and `ABD` read as `UPCOMING`, so screens and rankings would fall to the base price during an interruption | Map `INT`, `SUSP`, and an `ABD` with a minute to `LIVE` with `rawStatus` `SUSPENDED`, label `경기 중단`; the clock stands still and the refresh pace stays that of an upcoming match. Orders stay refused through `providerStatus`. An `ABD` without a minute stays `UPCOMING` |
| 2 | A live match without two full lineups stays at the base price; when the lineups arrive late, a goal already scored would be a free profit | Refuse orders with `422 LINEUP_UNCONFIRMED` until both lineups are there |
| 3 | The rates of a match cannot be read from the database | Prices stay (`areRatesUnknown`), orders get `503 QUOTE_STALE`, a ranking fails and is retried. An absent row means neutral rates |
| 4 | Trading volume of real matches is invented | 0 for real matches; screens hide a volume of 0 |
| 5 | `전체 시세` tab with invented days, weeks, and months | Removed for real and demo matches |
| 6 | Tier multiplier | Removed. The random demo ticks keep their factor 1.2, which is what the clamp always gave |
| 7 | Admin event tool | Works on demo matches only |
| 8 | Extra time | `Match.status` stays `LIVE`, so scores and the final statistics still arrive. `rawStatus` is `ET`, `BT`, or `P`, shown as `연장전`, `연장 휴식`, or `승부차기`. Only the trading status is `FT`; order forms say `정규시간 종료 · 거래 마감` |
| 9 | Stored prices in localStorage | Real matches store only the last prices with their `matchId`, without series and events; they are rebuilt from the match. Prices of another match are not restored |
| 10 | Public leagues | The API answers `422 PUBLIC_LEAGUES_CLOSED`; the form creates private leagues only and says so. Existing public leagues go on |
| 11 | A past match whose rates cannot be read has no earlier price to keep | The view says `시세를 불러오지 못했습니다` instead of showing the base price |

## File Map

| File | Change |
| :-- | :-- |
| `src/lib/matchMarket.ts` (new) | `resolvePricingClock`, `createMatchMarket`, `isRegularTimeOver`, `resolveTradingStatus`, `buildCandles` |
| `src/lib/matchPricing.ts` | `PricedPlayer.side` limits the search by name |
| `src/lib/repositories/fixturePricingInputsRepository.ts` | `attachPricingRates(matches, repo)` |
| `src/lib/matchFacts.ts`, `src/lib/matchSync.ts`, `src/types/index.ts` | Client fields, halt time, labels of interrupted matches and extra time |
| `src/lib/providers/ApiFootballProvider.ts` | `mapApiFootballStatus` for `INT`, `SUSP`, `ABD`, `LIVE`, `ET`, `BT`, `P`; refresh pace of interrupted matches |
| `src/lib/weights.ts`, `priceEngine.ts`, `orderGate.ts`, `marketTick.ts`, `src/utils/tier.ts` | One limit constant, final-price rule, no multiplier, no invented candles |
| `src/store/slices/syncMatchPlayers.ts`, `marketSlice.ts`, `marketHelpers.ts`, `portfolioSlice.ts`, `adminEventSimulator.ts` | Real matches use `createMatchMarket` |
| `src/lib/orders/orderPriceVerifier.ts`, `src/lib/auth/apiAuthService.ts`, `src/lib/repositories/ledgerRepository.ts`, `src/app/api/orders/route.ts` | Same, with final-price rule |
| `src/lib/historicalMatchPricing.ts`, `src/lib/leagues/leagueValuationService.ts` | Same; a ranking without a price fails instead of using the base price |
| `src/lib/playerQuote.ts`, `src/lib/marketListing.ts`, `composeTradeStore.ts` | Trading status, rankings without invented volume, restored prices |
| `src/lib/matches/loadMatchesForDate.ts`, `src/app/api/matches/route.ts` | Attach rates |
| `MatchTimelineChart.tsx`, `FullScreenCandleChartModal.tsx`, `MatchEventTimeline.tsx`, `TradeBottomSheet.tsx`, `PlayerOrderPanel.tsx`, `TopAssetHeader.tsx`, `MarketChartTabView.tsx`, `AdminPanel.tsx`, `HomePreview.tsx` | Same series, limit label, time since the last update |
| `MatchAccordionCard.tsx`, `FormationPitchModal.tsx`, `MatchListParts.tsx` | Trading status, final price, stoppage-time labels |
| `leagueApiService.ts`, `CreateLeagueModal.tsx`, `src/app/leagues/page.tsx` | Private leagues only |
| `CLAUDE.md`, `agents.md`, `README*.md`, `DEPLOYMENT.md`, spec, `docs/MISTAKES.md`, `STATUS.md` | Current state |

---

### Task 21: One price source and its data

No displayed or executed price changes in this task, except that an interrupted match keeps its price instead of showing the base price.

**Interfaces**

```ts
// src/lib/matchMarket.ts
export interface PlayerMarket {
  openPrice: number; // the base price
  currentPrice: number;
  previousPrice: number;
  highPrice: number;
  lowPrice: number;
  closePrice?: number;
  isPriceFinal: boolean;
  onPitch: boolean;
  events: MatchEvent[];
  priceHistory: PricePoint[]; // kickoff, then one point per minute, stoppage and half-time included
}
export interface MatchMarket {
  clock: PricingClock;
  quote(player: MarketPlayer, basePrice: number): PlayerMarket;
}
export function createMatchMarket(
  match: Match,
  options: { nowMs: number; asOfMs?: number; clock?: PricingClock }
): MatchMarket | null;
```

- `PricePoint` gains `slot` (0 at kickoff, then one per played minute) for the time axis; `timeLabel` is `45+2'`, `HT`, `90+3'`.
- `MatchEvent` gains `extraMinute`, as `ApiMatchEvent` has. `MatchEvent.type` also takes `TEAM_GOAL`, `TEAM_RED_CARD`, `OPPONENT_RED_CARD`, `SUB_IN`, and `SUB_OUT`, each with a label in `EVENT_TYPE_META`; an unknown type must not look like a goal. An event without a price effect is listed only for substitutions.
- `Match` gains `haltAgeMs` (client only, under 30 seconds) and `areRatesUnknown`. `pricingFacts` and `stoppagePlayed` leave the server-only fields of `toClientMatch`; only `ignoredGoalIds` is taken out of the facts.
- `buildCandles(points, minutes)` groups points; open is the close before, high and low are real prices.

- [x] Failing tests in `tests/matchMarket.test.ts`: every row of the table above; the clock moves by whole minutes, stops at 45 and 90, and stands still at half-time, in stoppage time, while settling, and while suspended; the same match as stored on the server and as received by a client whose clock is 10 minutes off gives the same price; namesakes on both sides; a transferred catalog player; final state after a substitution and a red card; two events in one minute; candles of 1, 3, 15 minutes and the whole match.
- [x] Failing tests for `attachPricingRates` (stored row, absent row, read failure), `toClientMatch`, the halt time in `stampProviderClock`, and `INT`/`SUSP`/`ABD`/`LIVE`/`ET`/`BT`/`P` in `mapApiFootballStatus`, `resolveMatchClock`, and `extrapolateProviderMinute`.
- [x] Implement, then break each key condition in a copy outside the repository and confirm that a test fails.
- [x] Type check, lint, all tests, documents, commit, push.

### Task 22: The switch

One commit. The old and the new engine never price the same real match.

- [ ] Read-only check of the production database: no league is active. The result goes to the owner; the check is repeated before deployment (`DEPLOYMENT.md`).
- [ ] Failing agreement test, `tests/pricingAgreement.test.ts`: one fixture with a goal, an own goal, a red card, a substitution, and stoppage time. Client sync, tick, order verifier, past-match snapshot, and league ranking give the same price for starters, a substitute, a substituted player, and a catalog player at 0', 30', 45+2', half-time, 60', 90+4', and full time, also after the season statistics change.
- [ ] Failing tests for the gate: limit from one constant, final price (sale allowed at the floor, purchase refused), in the ledger as well as before it, with an answer that is not read as missing points.
- [ ] Failing tests for the verifier: no client halt hint, no facts, no rates, no lineups, extra time, interrupted match; minute 0 is not 45.
- [ ] Failing tests for the store: a goalless live match moves; a removed goal takes its effect back; missing facts keep the price; a halt reaches every player of both teams; old localStorage entries do not reach a real match; no store update when nothing changed; a change of only the facts, the rates, or the halt is noticed; a list row without facts keeps those the client has; a national-team match; a player in two matches of one day; goals, assists, cards, and the last event come from the facts while the provider sends no player statistics.
- [ ] Failing tests for rankings: facts at `endsAt`, half-time and first-half stoppage at `endsAt`, a goal detected after `endsAt`.
- [ ] Failing tests for league creation (API and form default).
- [ ] Move the consumers; change old-rate tests to v3 values without dropping an assertion.
- [ ] Charts (a line by default), order forms (final price: sale only), header (`tickMarket` keeps its timer), match cards, spotlight; limit text from the constant.
- [ ] Mutation check, type check, lint, all tests, `next build`, browser at 375x812 and 1440x900 (demo PRE, LIVE, FT; a sample real match live, settling, halted, substituted player, extra time), zero console errors.
- [ ] `CLAUDE.md` (engine section), `agents.md` if it names the limit, `README*.md`, `DEPLOYMENT.md`, spec, `docs/MISTAKES.md`, `STATUS.md`; commit, push.

## Rollback

The switch is one commit without a database change. Reverting it restores the old prices; stored rates and facts stay valid.
