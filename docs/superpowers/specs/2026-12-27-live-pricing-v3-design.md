# Live Pricing v3 Design

Status: draft, awaiting owner approval. The owner has approved changing the frozen v2.5 pricing rules.

## Intent

Watching the live price of chosen players is the core of PitchTrade. During a real match a price must follow the match, not only the few players who score or are booked. Prices must also be fair: no position, moment, or score state may offer a free expected profit, because leagues rank people by return.

## Current behavior

Live prices do not use the v2.5 engine. Client sync, order verification, past-match snapshots, and league valuation each apply `MATCH_EVENT_PRICING_SPEC` rates times a tier multiplier. `scripts/simulateBalance.ts` checks a different model (`buildPriceSeries` with `WEIGHTS` and `RATES`), so its passing report says nothing about live prices.

| Problem | Evidence |
| :-- | :-- |
| Most players do not move | Only goals, assists, and cards count. Without one, the median high-low range over 90 minutes is 0.6%, all of it seeded noise |
| One goal nearly reaches the +15% cap | Tier B: 8.5% x 1.7 = 14.5%. Tier C: 18.7% |
| Buying attackers is free profit | Simulated mean return per match, tier B: FW +3.6%, MF +2.3%, DF and GK about 0% |
| Own goals are invisible | The provider keeps them only as team events, which never reach `Match.events` |
| Noise is predictable | It is seeded from the player id and minute, and it moves the executable price |
| Orders can fill at an old price | The verifier accepts an expired cached fixture of any age |

## Goals

- One pricing function for the client, order verifier, past matches, league valuation, and balance simulation.
- Team goals, conceded goals, and clean sheets move every player on the pitch.
- Expected return is about zero for every position, tier, score state, and holding period.
- One goal normally stays below the cap.
- A live order never fills against data older than the freshness limit.

## Non-goals

- Chart redesign, multi-view, and league changes (separate designs).
- Delayed fills against viewers who see a goal on TV first (public league design). A shorter refresh narrows that gap but does not close it.
- Player-specific or team-strength rates, and shot or pass signals (see Later stages).
- Random price movement on demo fixtures that have no event list; that path stays as it is.

## Anti-goals

- Made-up movement on a real match. If nothing happened, the chart shows that.
- Two implementations of one formula.
- A price jump that is known in advance.

## Approaches

All figures are from a throwaway simulation of the events the API supplies (4,000 to 6,000 matches per run). Phase 1 must reproduce the v3 figures in `scripts/simulateBalance.ts`.

| Approach | Result |
| :-- | :-- |
| 1. Add team events to today's rates | Smallest change, but positive expected return remains and must be tuned by hand |
| 2. Connect v2.5 as written | Position means about 0%. The clean-sheet bonus lands at a known minute: a defender bought at 44' and sold at 46' gains 1.43% on average |
| 3. **Fair-value pricing (chosen)** | v2.5 structure, with the clean-sheet bonus priced in continuously and goal drift tied to the score. The same 44' to 46' trade averages -0.01% |

## Pricing rules

The price is the base price plus what has happened, minus what was expected to happen so far:

```
return(m) = tier x ( events(m) - drift(m) + cleanSheet(m) - cleanSheet(entry) )
price(m)  = roundToTen( base x (1 + clamp(return(m), -0.15, +0.15)) )
```

Returns add up as percentage points of the base price. The sum is clamped only at the end. There is no noise term.

### Event weights

| Event | Applies to | Weight |
| :-- | :-- | --: |
| Goal at 0-0 | scorer | +8.5% |
| Goal when level (not 0-0) or one behind | scorer | +10% |
| Goal when ahead | scorer | +6% |
| Goal when two or more behind | scorer | +8.5% |
| Goal by DF or GK | scorer | +2% extra |
| Assist | assister | +4.5% |
| Team goal | teammates on the pitch, including the assister | +1% |
| Conceded | GK, DF / MF, FW on the pitch | -2% / -1.5% |
| Yellow card / red card | player | -2.5% / -15% |

An own goal gives the scoring team +1% and the other team the conceded weight. The player who scored it gets no extra penalty.

### Tier multiplier

S 0.85, A 1.0, B 1.1, C 1.2 (today 1.2, 1.4, 1.7, 2.2). Cheaper players stay livelier. Multiplying the whole return keeps the expected value at zero.

### Drift

For each on-pitch minute from 1 to 90, subtract the expected value of that minute, using the score before the minute:

```
drift per minute = ( GOAL[pos]   x (goalWeight(score) + defenderBonus)
                   + ASSIST[pos] x assist
                   + (1.4 - GOAL[pos]) x teamGoal
                   + 1.4 x conceded[pos]
                   + YELLOW[pos] x yellow + RED[pos] x red ) / 90
```

Rates come from `RATES` in `src/lib/weights.ts`; 1.4 is its goals per team per match. `KEY_ACTION` is left out because the live feed has no such event; including it would push every price down.

### Clean sheets (DF and GK)

A clean sheet at 45' is worth 2% and at 75' 2.5%. The bonus is priced by its probability instead of being paid at the whistle. While the team has not conceded, with `h = 1.4 / 90`:

```
cleanSheet(m) = 2.0% x exp(-h x max(0, 45 - m)) + 2.5% x exp(-h x max(0, 75 - m))
```

When the team concedes, each part not yet earned becomes 0. A goal recorded at 45' (including first-half stoppage time) cancels the 45' part, and one at 75' cancels the 75' part.

### Who is priced

- Starters enter at minute 0; substitutes enter at their substitution minute. An unused substitute stays at the base price.
- Team events and drift apply for minutes `entry < m <= exit`. A player's own event in the entry minute also counts.
- After a substitution or red card the price is frozen.
- Without a confirmed lineup (`SCORE_ONLY` provider or `usesDummyLineup`), real-match prices stay at the base price until the lineup arrives.
- Half-time and full time freeze the price. Drift stops at 90; events up to 95' still count. The small upward bias this leaves in stoppage time is accepted.

### Reference values

Tier A, for unit tests:

| Case | Return |
| :-- | --: |
| 0-0 at full time: FW / MF / DF / GK | -1.55% / -0.61% / +4.14% / +4.08% |
| DF drop when the first goal is conceded at 40', before that minute's drift | -5.30% |

### Simulated result

| Metric (starters) | Today, tier B | v3, tier A | v3, tier C |
| :-- | --: | --: | --: |
| Mean return FW / MF / DF / GK | +3.60 / +2.33 / 0.00 / +0.12% | -0.08 / +0.02 / +0.01 / -0.02% | -0.13 / +0.01 / 0.00 / -0.02% |
| Players whose range exceeds 1% | 29% (noise excluded) | 94% | 98% |
| Median range | 0% (noise excluded) | 4.8% | 5.7% |
| Reach the +15% cap | 2.6% | 0.7% | 1.9% |
| One-goal scorers who reach the cap | 10% | 2% | 9% |

At tier A, holding from 60' to 90' when leading, level, or one behind averages within +/-0.1% for every position. A player sees about 2.6 moves of 0.5% or more per match, so long quiet spells remain. Substitutes entering the match were not simulated; phase 1 must cover them.

## Data: scoring timeline

Add an optional field to `Match`:

```ts
interface ScoringEntry {
  /** `${matchId}-goal-${side}-${n}`, where n is that side's nth goal. */
  id: string;
  minute: number;
  side: "HOME" | "AWAY";
  scorerId?: string;
  assistId?: string;
  isOwnGoal?: boolean;
  /** The score changed but the goal event has not arrived yet. */
  provisional?: boolean;
  detectedAt?: number;
}
```

- `ApiFootballProvider` builds it from the goal events, own goals included. It is a separate field because existing consumers price an unknown event type as a goal.
- If the score is ahead of the goal events, add provisional entries at the current minute. Team effects then apply at once, and the scorer's bonus follows when the event arrives under the same id.
- If the score is behind the goal events, the score wins: drop that side's latest entries. This covers goals cancelled by VAR before the event list is corrected.
- `detectedAt` carries over by id. Any added, removed, or newly attributed entry updates `Match.lastScoringChangeAt`, which starts the existing 30-second order halt for both teams. Red cards keep starting it as today.
- Old cached fixtures lack the field; build it from their `GOAL` events. Own goals are missing there, so those past prices are approximate.

## Code structure

New pure module `src/lib/matchPricing.ts`:

```ts
priceMatchPlayer(input: {
  match: Match;
  player: { id: string; name: string; englishName?: string; position: Position };
  basePrice: number;
  minute: number;
  asOfMs?: number;
}): { currentPrice; minuteReturns; events; onPitch }
```

- It finds the player's side, entry, and exit minutes with the id, name, and team matching now in `historicalMatchPricing.ts`.
- `events` holds every event that moved the player, team events included, with its actual impact for charts and event chips.
- High, low, price history, and candles are aggregated from `minuteReturns`. Candles have no invented wicks. "15분" groups 15 minutes, and "전체" shows the whole match instead of invented past days.

| File | Change |
| :-- | :-- |
| `src/lib/weights.ts`, `src/utils/tier.ts` | v3 weights and tier multipliers |
| `src/store/slices/syncMatchPlayers.ts`, `marketSlice.ts` | Real fixtures price through `priceMatchPlayer` |
| `src/lib/orders/orderPriceVerifier.ts` | Same call; freshness check |
| `src/lib/historicalMatchPricing.ts` | Same call; its event collection moves into the new module |
| `src/lib/leagues/leagueValuationService.ts` | No formula change; it values through the snapshots above |
| `src/lib/marketPricingSpec.ts` | Keeps labels and icons; `baseRate` and minute shifting apply only to the demo path |
| `scripts/simulateBalance.ts` | Simulates matches through `priceMatchPlayer` |
| `src/components/market/*Chart*` | Read the new series; layout unchanged |

`buildPriceSeries` and `expectedReturn` are removed once nothing uses them. `resolvePlayerQuote` stays the only quote entry point for UI and orders. The synthetic volume formula stays until the chart design decides what volume should mean.

## Freshness

- **Server refresh:** live cache lifetime goes from 35 to 20 seconds. One refresh costs one date call plus one per 20 live fixtures, so 8 hours of live matches use about 2,900 to 4,300 of the 7,500 daily calls. Below 1,500 remaining calls the lifetime is 35 seconds, below 500 it is 60.
- **One refresh at a time:** server instances share a short lease on the date's `fixtures_cache` row (new nullable column `refresh_lease_until`, claimed with a conditional `UPDATE`). An instance that does not get it serves the stored snapshot. An expired lease can be taken over.
- **Client polling:** 20 seconds while a match is live and the tab is visible. A new `GET /api/matches/live` returns only live fixtures' status, minute, score, events, and scoring timeline, without lineups, so faster polling does not resend the full list. Fixtures that just finished are included until the client's next full load.
- **Orders:** the verifier advances the cached minute by the snapshot's age. If a live snapshot is older than twice the current lifetime plus 5 seconds (45 seconds normally), it refreshes once. If it is still too old, the order is rejected with `503 QUOTE_STALE` and the message `실시간 시세를 갱신하고 있습니다. 잠시 후 다시 시도해주세요.`

## Rollout

Each phase is committed and verified on its own. Prices change only in phase 3.

1. **Engine:** `matchPricing.ts`, weights for v3 beside the current ones, simulator, unit tests.
2. **Data:** scoring timeline in the provider and cache, with fallback for old fixtures.
3. **Switch:** move every consumer in one commit, remove unused v2.5 code, and update the frozen-engine section of `CLAUDE.md`.
4. **Freshness:** cache lifetime, lease migration, live endpoint, polling, and the order age check.
5. **Live check:** measure one real match day (below).

Before phase 3, confirm that no league is active, because its ranking would shift. Finalized leagues keep their stored results. Unsold holdings in default wallets are revalued under the new rules; cash and past trades do not change.

## Verification

- Unit tests: the reference values; every weight and score state; substitutes; red card; own goal; provisional goal; VAR cancellation; two events in one minute; cap; half-time.
- Agreement test: one fixture gives the same price through client sync, order verifier, past-match snapshot, and league valuation at several minutes.
- Simulator pass criteria for every tier: position means within +/-0.3%; every tested entry and exit window within +/-0.3%, including 43' to 46', 60' to 76', and substitutes from entry to full time; at least 90% of starters range over 1%; cap reached by at most 3% of starters and 12% of one-goal scorers.
- Existing tests that assert old rates change to v3 values. No assertion is dropped.
- Browser check at 375x812 and 1440x900 with zero console errors.
- Real match day, needing the API key and the PitchTrade database: calls per hour, delay from goal to price change, `409` and `503` order rates, and client-server price differences.

## Later stages

1. **Player and team rates.** Position averages undervalue strong players. In the simulation, attackers of a much stronger team average +2.4% per match and a star forward +1.4%. Season statistics already collected for the radar can supply per-player rates once the other seven leagues are loaded. Do this before the first public league.
2. **Shots, key passes, and saves.** These fill quiet spells with real signals. They need the phase 5 measurement first, to learn how often the API updates and corrects them.

## Left to the builder

- Internal function split, test file layout, and the lease duration.
- Exact response shape of `GET /api/matches/live`.
