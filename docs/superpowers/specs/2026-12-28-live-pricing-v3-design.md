# Live Pricing v3 Design

Status: draft, awaiting owner approval. The owner has approved changing the frozen v2.5 pricing rules.

## Intent

PitchTrade is a virtual football-player trading app with closed, non-cashable points. Watching the live price of chosen players is its core. During a real match a price must follow the match, not only the few players who score or are booked. It must also be fair: no position, team, moment, or score may offer a free expected profit, because leagues rank people by return.

## Current behavior

Client sync, order verification, past-match snapshots, and league valuation each apply `MATCH_EVENT_PRICING_SPEC` rates times a tier multiplier. `scripts/simulateBalance.ts` checks a different model (`buildPriceSeries`), so its passing report says nothing about live prices.

| Problem | Evidence |
| :-- | :-- |
| Most players do not move | Only goals, assists, and cards count. Otherwise the median 90-minute range is 0.6%, all seeded noise |
| One goal nearly reaches the +15% cap | Tier B +14.5%, tier C +18.7% |
| Buying attackers is free profit | Simulated mean per match, tier B: FW +3.6%, MF +2.3%, DF and GK about 0% |
| Own goals are invisible | They never reach `Match.events` |
| Noise is predictable | It is seeded from player id and minute, and it moves the executable price |
| Orders can fill at an old price | The verifier accepts an expired cached fixture of any age |

## Goals

- One pricing function for the client, order verifier, past matches, league valuation, simulator, and backtest.
- Team goals, conceded goals, and clean sheets move every player on the pitch.
- Expected return is close to zero for every position, tier, team strength, score, and holding period, **proven on real finished matches before the switch**.
- One goal normally stays below the cap.
- A live order never fills against data older than the freshness limit.

## Non-goals

- Chart redesign, multi-view, and league changes (separate designs).
- Delayed fills against viewers who see a goal on TV first (public league design). A shorter refresh narrows that gap but does not close it.
- Shot, key-pass, and save signals (see Later).
- Demo fixtures without an event list; that path stays as it is.

## Anti-goals

- Made-up movement on a real match.
- Two implementations of one formula.
- A price jump that is known in advance.
- Tuning weights on the same matches that judge them.

## Approaches

| Approach | Trade-off |
| :-- | :-- |
| 1. Add team events to today's rates | Smallest change, but attackers keep a positive expected return |
| 2. Connect v2.5 as written | Position means about 0%, but the clean-sheet bonus lands at a known minute: a defender bought at 44' and sold at 46' gains 1.43% on average |
| 3. Fair value with one rate per position | Closes both gaps, but strong teams stay profitable: their attackers average +2.3% per match |
| 4. **Fair value with match rates (chosen)** | Also removes most of the strong-team profit. Needs season data for each league and a stored set of rates per fixture |

## Pricing rules

The price is the base price plus what has happened, minus what was expected to happen so far:

```
return(m) = tier x ( events(m) - drift(m) + cleanSheet(m) - cleanSheet(entry) )
price(m)  = roundToTen( base x (1 + clamp(return(m), -0.15, +0.15)) )
```

Returns add up as percentage points of the base price and are clamped only at the end. There is no noise term.

### Event weights

| Event | Applies to | Weight |
| :-- | :-- | --: |
| Goal at 0-0, or when two or more behind | scorer | 8.5% x surprise |
| Goal when level (not 0-0) or one behind | scorer | 10% x surprise |
| Goal when ahead | scorer | 6% x surprise |
| Assist | assister | +4.5% |
| Team goal | teammates on the pitch, including the assister | +1% |
| Conceded | every player on the pitch | -2% |
| Yellow card / red card | player | -2.5% / -15% |

An own goal gives the scoring team +1% and the other team -2%. The player who scored it gets no extra penalty.

```
surprise = clamp( sqrt(0.2 / expectedGoals), 0.8, 1.2 )
```

`expectedGoals` is the player's expected goals over 90 minutes of this match. A goal from a likely scorer is worth less and one from a defender more, and a quiet forward loses less while waiting for a goal. At position averages the factor is FW 0.85, MF 1.20, DF 1.20, GK 1.20.

### Tier multiplier

S 0.85, A 1.0, B 1.1, C 1.2 (today 1.2, 1.4, 1.7, 2.2). It multiplies the whole return, so the expected value stays near zero.

### Match rates

Expected goals depend on both teams and on the player:

```
strength(team)    = attack or defense, relative to the league average per match
                  = (matches x observed ratio + 8) / (matches + 8)
teamGoals(home)   = league home average x attack(home) x defense(away)
teamGoals(away)   = league away average x attack(away) x defense(home)
goalShare(player) = (goals / teamGoalsPerMatch + 8 x positionShare) / (minutes / 90 + 8)
expectedGoals     = teamGoals x goalShare
```

- The attack ratio is goals scored per match over the league average; the defense ratio is goals conceded per match over the league average. Assist share uses the goal-share formula with assists. The constant 8 pulls small samples towards the average.
- `positionShare` is the position's `GOAL` or `ASSIST` value in `RATES` divided by 1.4. Clamp `teamGoals` to 0.6 to 2.8 and `goalShare` to at most 0.6.
- Team goals come from the season fixture list that `fetchFinishedLeagueFixtureIds` already downloads (keep the scores, not only the ids), so no extra API call is needed. Goals, assists, and minutes come from `player_season_stats`.
- **Rates are fixed before kickoff.** The server computes them once per fixture and stores them in a new table `fixture_pricing_inputs` (fixture id, pricing version, both `teamGoals`, player shares) with insert-if-absent. Every consumer reads that row, so later statistics never change a live or finished price.
- **Neutral rates:** without data, `teamGoals` is 1.4 and shares are position averages. This applies to cups, international matches, leagues outside `RADAR_SUPPORTED_LEAGUES`, and fixtures already finished at the switch. A fixture on neutral rates keeps them until full time.

### Drift

For each on-pitch minute from 1 to 90, subtract that minute's expected value, using the score before the minute:

```
drift(minute) = share(minute) x ( expectedGoals x goalWeight(score) x surprise
                                + expectedAssists x 4.5%
                                + (teamGoals - expectedGoals) x 1%
                                - opponentGoals x 2% )
              - ( yellowRate x 2.5% + redRate x 15% ) / 90
```

`share` spreads 45% of goals over minutes 1 to 45 and 55% over minutes 46 to 90. This split is an assumption for the backtest to confirm. Card rates come from `RATES`. `KEY_ACTION` is left out because the live feed has no such event.

### Clean sheets (DF and GK)

A clean sheet at 45' is worth 2% and at 75' 2.5%, priced by probability instead of paid at the whistle. While the team has not conceded:

```
cleanSheet(m) = 2.0% x P(no goal conceded from m to 45) + 2.5% x P(no goal conceded from m to 75)
P(from a to b) = exp( -opponentGoals x sum of share over minutes a+1 to b ), and 1 when a >= b
```

When the team concedes, each part not yet earned becomes 0. A goal recorded at 45' (including first-half stoppage time) cancels the 45' part, and one at 75' cancels the 75' part.

### Who is priced

- Starters enter at minute 0, substitutes at their substitution minute. An unused substitute stays at the base price.
- Team events and drift apply for `entry < m <= exit`. A player's own event in the entry minute also counts.
- After a substitution or red card the price is frozen.
- Without a confirmed lineup (`SCORE_ONLY` provider or `usesDummyLineup`), prices stay at the base price until it arrives.
- Half-time and full time freeze the price. Drift stops at 90; events up to 95' still count. In simulation this leaves an attacker +0.03% from 90' to full time.

### Reference values for unit tests

Tier A, neutral rates:

| Case | Return |
| :-- | --: |
| 0-0 at full time: FW / MF / DF / GK | -0.48% / -0.14% / +4.06% / +3.99% |
| DF drop when the first goal is conceded at 40', before that minute's drift | -5.21% |

## Evidence so far

A throwaway simulation generated matches from one set of probabilities and priced them with another. The generated matches had uneven teams (attack and defense spread 25%), uneven players (50%), home advantage, more late goals, trailing teams scoring 10% more, and 3% own goals. The pricing side saw only noisy season totals from 15 matches. Each row covers 5,000 matches at tier A.

| Mean return per match | One rate per position, fixed goal weights | Chosen design |
| :-- | --: | --: |
| FW / MF / DF / GK | -0.14 / -0.10 / -0.01 / 0.00% | -0.14 / -0.07 / -0.03 / -0.04% |
| Attackers of a team expected to score over twice as much as its opponent | +2.18% | **+0.43%** |
| Defenders of the same team | +2.57% | +0.61% |
| Forwards expected to score over 0.5 goals | +2.62% | +0.52% |
| Attackers of the weak team | -2.40% | -0.75% |

| Feel and safety | One rate per position, fixed goal weights | Chosen design |
| :-- | --: | --: |
| Attackers: median return | -1.39% | -0.78% |
| Attackers who finish above the base price | 35% | 42% |
| Players whose range exceeds 1% | 94% | 96% |
| Players who reach +15% | 0.8% | 0.7% |
| One-goal scorers who reach +15% | 2% | 2% (tier C 8%) |

This shows that the rules tolerate imperfect inputs. It does not prove fairness on real football: the generated world is still an assumption.

### Known limits

- **Early season:** with 5 matches of data, strong-team attackers still average +1.3%.
- **Quiet stars fall more.** A forward expected to score over 0.5 goals who does not score averages -3.0%. Fairness requires this: the possible goal is worth more than for other players.
- **Quiet spells remain.** Real extra movement needs the signals under Later.

## Proof on real matches (gate before the switch)

`scripts/backtestPricing.ts` replays finished league matches through the production pricing function.

- **Data:** the last two completed seasons of the five largest leagues, from API-Football. At 20 fixtures per call this is about 200 calls, stored locally and not committed. First confirm that the current plan serves those seasons.
- **No hindsight:** rates for a match use only matches played before it. Each team's first five matches are reported separately.
- **Separate tuning and judging:** weights and constants may be adjusted on the older season only. The newer season is judged once with the final values.

Pass criteria on the newer season, tier A, with 95% intervals resampled by match:

| Check | Limit on the mean |
| :-- | --: |
| Each position, start to full time | within +/-0.3% |
| Substitutes, entry to full time | within +/-0.3% |
| Windows 43'-46', 60'-76', 60'-end, 90'-end, by position and by leading, level, or behind | within +/-0.3% |
| Strong-team attackers and defenders, weak-team attackers, top scorers | within +/-1.0% |
| Starters who move over 1% | at least 90% |
| Starters / one-goal scorers who reach the cap | at most 3% / 12% |

An interval lying wholly outside its limit fails. One that crosses the limit is inconclusive and needs more matches, not a looser limit. If the gate fails, v3 does not go live; the owner sees the report and decides the next step.

## Scoring timeline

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

- `ApiFootballProvider` builds it from goal events, own goals included. It is separate from `Match.events` because existing consumers price an unknown event type as a goal.
- If the score is ahead of the goal events, add provisional entries at the current minute. Team effects apply at once, and the scorer's bonus follows under the same id.
- If the score is behind, the score wins: drop that side's latest entries. This covers goals cancelled by VAR before the event list is corrected.
- `detectedAt` carries over by id. Any added, removed, or newly attributed entry updates `Match.lastScoringChangeAt`, which starts the existing 30-second order halt for both teams. Red cards keep starting it.
- For old cached fixtures, build the field from their `GOAL` events. Own goals are missing there, so those past prices are approximate.

## Code structure

New pure module `src/lib/matchPricing.ts`:

```ts
priceMatchPlayer(input: {
  match: Match;
  rates: FixtureRates;
  player: { id: string; name: string; englishName?: string; position: Position };
  basePrice: number;
  minute: number;
  asOfMs?: number;
}): { currentPrice; minuteReturns; events; onPitch }
```

- It matches players by id, name, and team as `historicalMatchPricing.ts` does now.
- `events` lists everything that moved the player, team events included, with its actual impact.
- High, low, history, and candles come from `minuteReturns`. "15분" groups 15 minutes and "전체" shows the whole match, without invented wicks or past days.

| File | Change |
| :-- | :-- |
| `src/lib/weights.ts`, `src/utils/tier.ts` | v3 weights and tier multipliers |
| `src/lib/matchRates.ts` (new), `src/db/schema.ts` | Rate formulas, `fixture_pricing_inputs`, stored team totals |
| `src/lib/radarRefreshService.ts` | Keep season scores; fix its two known bugs first (below) |
| `syncMatchPlayers.ts`, `marketSlice.ts`, `orderPriceVerifier.ts`, `historicalMatchPricing.ts` | Call `priceMatchPlayer` for real fixtures |
| `src/lib/marketPricingSpec.ts` | Keeps labels and icons; its rates apply only to the demo path |
| `scripts/simulateBalance.ts`, `scripts/backtestPricing.ts` (new) | Run the production function |
| `src/components/market/*Chart*` | Read the new series; layout unchanged |

League valuation needs no formula change because it uses the past-match snapshots. `resolvePlayerQuote` stays the only quote entry point for UI and orders. Unused v2.5 functions are removed at the switch.

The radar refresh bugs block the season data: a failing league is retried every hour and starves the others, and an empty middle page can store an incomplete player list.

## Freshness

- **Server refresh:** live cache lifetime goes from 35 to 20 seconds. One refresh costs one date call plus one per 20 live fixtures: an estimated 2,900 to 4,300 of 7,500 daily calls for 8 hours of live matches. Below 1,500 remaining calls the lifetime is 35 seconds, below 500 it is 60.
- **One refresh at a time:** server instances share a short lease on the date's `fixtures_cache` row (nullable column `refresh_lease_until`, claimed with a conditional `UPDATE`). Others serve the stored snapshot. An expired lease can be taken over.
- **Client polling:** 20 seconds while a match is live and the tab is visible. A new `GET /api/matches/live` returns only status, minute, score, events, and scoring timeline of live and just-finished fixtures.
- **Orders:** the verifier advances the cached minute by the snapshot's age. If a live snapshot is older than twice the current lifetime plus 5 seconds (45 seconds normally), it refreshes once. If it is still too old, the order is rejected with `503 QUOTE_STALE` and the message `실시간 시세를 갱신하고 있습니다. 잠시 후 다시 시도해주세요.`

## Rollout

Live prices change only in phase 5.

1. **Engine:** `matchPricing.ts`, `matchRates.ts`, v3 weights beside the current ones, simulator, unit tests.
2. **Backtest:** run the gate above. Stop here if it fails.
3. **Season data:** fix the radar refresh bugs, load all eight supported leagues, store team totals and fixture rates.
4. **Scoring timeline:** provider and cache, with the fallback for old fixtures.
5. **Switch:** move every consumer in one commit and update the frozen-engine section of `CLAUDE.md`. First confirm that no league is active, because its ranking would shift.
6. **Freshness:** cache lifetime, lease, live endpoint, polling, order age check.
7. **Live check:** measure one real match day.

At the switch, unsold holdings in default wallets are revalued; cash, past trades, and finalized leagues do not change. Public leagues open only after phase 7, and only on fixtures with match rates where both teams have played at least 10 league matches.

## Other verification

- Unit tests: reference values; every weight and score state; surprise limits; neutral rates; substitutes; red card; own goal; provisional goal; VAR cancellation; two events in one minute; cap; half-time.
- Agreement test: one fixture gives the same price through client sync, order verifier, past-match snapshot, and league valuation at several minutes, also after season statistics change.
- Existing tests that assert old rates change to v3 values. No assertion is dropped.
- Browser check at 375x812 and 1440x900 with zero console errors.
- Real match day: calls per hour, delay from goal to price change, `409` and `503` order rates, client-server price differences.

## Later

- **Shots, key passes, and saves** as small live signals to fill quiet spells, after phase 7 shows how often the API updates and corrects them. They must pass the same backtest.
- **Previous-season totals** as the starting point for early-season rates.

## Left to the builder

- Internal function split, test layout, table column names, and lease duration.
- Response shape of `GET /api/matches/live` and backtest report format.
