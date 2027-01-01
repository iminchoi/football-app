# Live Pricing v3 Design

Status: approved; all phases are in the code, and [one match evening](../../LIVE_DAY_REPORT.md) was measured. Plans: [phases 1 and 2](../plans/2026-12-28-live-pricing-v3-phase-1-2.md), [extra check and phases 3 and 4](../plans/2026-12-29-live-pricing-v3-phase-3-4.md), [phase 5](../plans/2026-12-31-live-pricing-v3-phase-5.md), [phases 6 and 7](../plans/2026-12-31-live-pricing-v3-phase-6-7.md).

## Intent

PitchTrade is a virtual football-player trading app with closed, non-cashable points. Watching the live price of chosen players is its core. During a real match a price must follow the match, not only the few players who score or are booked. It must also be fair: no position, team, moment, or score may offer a free expected profit, because leagues rank people by return.

## Problems of the v2.5 engine

| Problem | Evidence |
| :-- | :-- |
| Most players do not move | Only goals, assists, and cards count. Otherwise the median 90-minute range is 0.6%, all seeded, predictable noise |
| One goal nearly reaches the +15% limit | Tier B +14.5%, tier C +18.7% |
| Buying attackers is free profit | Simulated mean per match, tier B: FW +3.6%, MF +2.3%, DF and GK about 0% |
| The balance report checks another model | `scripts/simulateBalance.ts` runs `buildPriceSeries`, which live prices never use |
| Orders can fill at an old price | The verifier accepts an expired cached fixture of any age |
| Order halts are unreliable | `detectedAt` is inherited from process memory only, so a cold server instance stamps an old goal as new |
| Minutes are compressed | First-half stoppage events are stored at 45', late ones at 95'; extra time and shootouts are mapped to second half, 95' |

## Goals

- One pricing function for the client, order verifier, past matches, league valuation, simulator, and backtest.
- Goals, conceded goals, and clean sheets move every player on the pitch.
- Expected return is close to zero for every position, team strength, score, and holding period, **proven on real finished matches before the switch**.
- A live order fills only on fresh data that agrees with the score.

## Non-goals

- Chart redesign, multi-view, and league features (separate designs).
- Removing the advantage of people who see an event on TV before the API reports it. Fresh data and halts narrow it. The public league design must fill orders at a snapshot fetched after the order.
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
| 2. Connect v2.5 as written | The clean-sheet bonus lands at a known minute: a defender bought at 44' and sold at 46' gains 1.43% on average |
| 3. Fair value with one rate per position | Simple, but attackers of much stronger teams average about +2.7% per match |
| 4. **Fair value with match rates (chosen)** | Cuts that to about +0.4%. Needs season data per league and stored rates per fixture |

## Pricing rules

The price is the base price plus what has happened, minus what was expected to happen so far:

```
return(t) = events(t) - drift(t) + cleanSheet(t) - cleanSheet(entry)
price(t)  = roundToTen( base x (1 + clamp(return(t), -0.30, +0.30)) )
```

Returns add up as percentage points of the base price. There is no noise term and no tier multiplier; tiers keep their label and share supply.

### Event weights

| Event | Applies to | Weight |
| :-- | :-- | --: |
| Goal | scorer | +8% |
| Assist | assister | +4% |
| Team goal | teammates on the pitch, including the assister | +1% |
| Conceded | every player on the pitch | -2% |
| Yellow card / red card | player | -2.5% / -15% |

A goal is worth the same at every score. An own goal gives the scoring team +1% and the other team -2%, with no extra penalty for the player who scored it.

### Price limit

The limit widens from +/-15% to +/-30%. A tight limit breaks fairness: near the floor a buyer risks little and can gain a lot, and near the ceiling a holder can only lose. At +/-15%, players already above +10% lost 0.3% on average in simulation; at +/-30% that falls to 0.1% or less, and about 0.01% of players reach the limit. It also stops a red card from landing on the floor, where selling is blocked.

- At a limit, today's order rules stay: no buying at the ceiling, no selling at the floor.
- A player whose price is final (substituted or sent off) can always be sold and never bought.

### Match rates

```
strength(team)  = (goals / league average per match + 8) / (matches + 8)
teamGoals(home) = league home average x attack(home) x defense(away)
teamGoals(away) = league away average x attack(away) x defense(home)
goalRate(player)   = (goals + 48 x position goal rate) / (minutes / 90 + 48)
goalShare(player)  = 0.971 x goalRate(player) / sum of goalRate over the team's players now on the pitch
```

- `goals` is goals scored for attack and conceded for defense, so a team without matches gets exactly 1. Clamp `teamGoals` to 0.4 to 3.2.
- Shares are recalculated from the next minute after each substitution or red card. They always add up to 0.971 (the rest is own goals), so a missing star's goals pass to the players on the pitch and no share can exceed 0.971. The change affects only later drift and never moves the price by itself.
- `assistShare` uses the same formula with assists and sums to 0.685.
- Position rates have five groups, because the app's four-line grouping counts the three behind a striker in a 4-2-3-1 as MF, which would misprice them. Per 90 minutes, yellow cards per full match spent unbooked:

| Group | Goals | Assists | Yellow cards |
| :-- | --: | --: | --: |
| ST | 0.388 | 0.121 | 0.146 |
| Wide and attacking midfield (LW, RW, LAM, CAM, RAM) | 0.204 | 0.155 | 0.167 |
| Other midfield | 0.0828 | 0.0914 | 0.253 |
| DF | 0.0431 | 0.0493 | 0.215 |
| GK | 0.001 | 0.00189 | 0.0588 |

- The provider lists substitutes with a line (G, D, M, F) and no formation place, and the app fills their detailed position by list order. An entry without a formation place therefore uses one rate per line, measured from substitutes. FW 0.401/0.185/0.246, MF 0.186/0.166/0.307, DF 0.0633/0.102/0.256. A goalkeeper always uses the GK row, because substitute goalkeepers are too rare to measure.
- `scripts/backtestPricing.ts tune` measures the constants 8, 48, 0.971, and 0.685, both rate tables, and the card, red-card, and goal-timing values below on the 2,916 regular-season matches of season 2023. The constants 8 and 48 are the candidates with the highest Poisson likelihood; a best candidate at the end of its list means that the list is too short. Goalkeepers scored no goal, so 0.001 is an assumption.
- **Source:** team scores and player goals, assists, and minutes are summed from the records of the season's finished fixtures (`season_fixture_lineups.record_json`, [rules](../../RADAR_PERCENTILE_RULES.md), section 7), which the daily radar refresh stores without extra calls. They are per-player rates, so a mid-season transfer needs no team column. Read only the fixture's own league and season; without a record, use the position rate. `player_season_stats` is not used, because `/players` is not reliable for players who changed clubs (see Proof on real matches).
- **Fixed per fixture:** the server computes rates on the first snapshot with a confirmed lineup and stores them in `fixture_pricing_inputs` with insert-if-absent. It stores `goalRate` and `assistRate` for the starters and the bench, plus both `teamGoals`. The row is keyed by fixture and pricing version. The kickoff cron does this every 5 minutes (`src/lib/kickoffRatesService.ts`): it requests supported-league fixtures from 60 minutes before the kickoff to 30 minutes after it (a kickoff can be late) that have no row (`/fixtures?ids=`) and stores the rates once both lineups are published, but only while the fixture has not started (`NS`): later rates would change the prices of a running match. It skips a fixture that is called off or has no time, a league without a completed refresh, a fixture of another season than that run, and a league whose finished fixtures have no records yet, so that near-neutral rates are never fixed by accident. A fixture that starts without a row uses neutral rates.
- **Difference from the backtest:** a league refreshes once a day, so a match that ended since the last refresh, usually earlier the same day, can be missing from the rates. The backtest counts every match that ended before kickoff.
- **Neutral rates:** `teamGoals` 1.4 and position rates. They apply to cups, international matches, and leagues outside `RADAR_SUPPORTED_LEAGUES`. They leave attackers of much stronger teams about +2.3% in the simulation, so public leagues must not use such fixtures.

### Drift

Each on-pitch minute subtracts its expected value:

```
drift(minute) = share(minute) x ( teamGoals x ( goalShare x 8% + assistShare x 4% + (1 - goalShare) x 1% )
                                - opponentGoals x 2% )
              - card expectation(minute)
```

- `share` splits a match's goals as 40.44% over 1' to 45', 3.52% first-half stoppage, 48.4% over 46' to 90', and 7.64% second-half stoppage.
- **Stoppage time** is charged per minute actually played: the 3.52% and 7.64% divided by an average length of 3 and 6 minutes. There is no cap and no remainder at the whistle, so its length creates neither free minutes nor a jump. Each match stores the played length of both periods; a finished match without it uses the averages.
- **Card expectation:** 35.1% falls in the first half and 64.9% in the second, spread evenly within each half, for yellow and red cards alike. An unbooked player is charged `yellowRate x 2.5% + 0.00479 x 15%` per match. A booked player is charged only `0.0621 x 15%`, because the next yellow is a red. Both are rates for a full match spent in that state. Stoppage minutes carry no card expectation; if 5% to 15% of cards fall in second-half stoppage, that costs a holder about 0.02% to 0.06% there.
- **Second yellow:** one player can get at most one -2.5% and one -15%. A second yellow is priced as a red card, whether the provider sends one event or two.

### Red cards

Multiply the ten-man team's `teamGoals` by 0.52 and the other team's by 1.63, in the clean-sheet probability at once and in drift from the next minute, stoppage minutes included. The clean-sheet revaluation therefore happens with the card itself, inside the order halt. Every further red card multiplies again, so ten against ten is 0.85 for both teams. The player sent off keeps the clean-sheet value that minute would have had without the card; only the -15% is added. Without this, buying the eleven-man team after a red card gains on average.

### Clean sheets (DF and GK)

A clean sheet at half-time is worth 2% and at 75' 2.5%, priced by probability instead of paid at the whistle:

```
cleanSheet(t) = 2.0% x P(no goal conceded until half-time) + 2.5% x P(no goal conceded until 75')
P = exp( -opponentGoals x share remaining until that point )
```

The first part is final only when the half-time or second-half status arrives, never at 45'. During first-half stoppage, the remaining share assumes the rest of the average 3 minutes and at least 1 more. When the team concedes, each part not yet earned becomes 0.

### Who is priced, and when

- Starters enter at kickoff, substitutes when they come on. An unused or unlisted player stays at the base price. Without a confirmed lineup, everyone does.
- Events are ordered by minute and stoppage minute, so a player replaced at 45+1 is not charged for a goal at 45+4.
- After a substitution or red card the price is final.
- Half-time freezes the price. The match closes at the end of regular time: extra time and shootouts neither move prices nor allow trading.

### Reference values for unit tests

Inputs: both `teamGoals` 1.4; attacker shares 0.2 goals and 0.1 assists, yellow rate 0.10; defender shares 0.0225 and 0.033, yellow rate 0.18; red rate 0.005; cards spread evenly, no booked-player rule; average stoppage lengths.

| Case | Return |
| :-- | --: |
| 0-0 at full time: attacker / defender | -0.80% / +4.12% |
| Defender, first goal conceded at 40', change from the end of 39' without that minute's drift | -5.20% |

## Evidence so far

`scripts/simulateBalance.ts --matches=2000 --seeds=5` generates 10,000 matches from one set of probabilities and prices them with the production pricer and noisy season totals. Teams and players are uneven, trailing teams score 10% more and leading teams 10% less, 3% of goals are own goals, red cards change scoring rates, and stoppage time varies. It assumes that the goal timing, card rates, and red-card factors in the config are right.

"True" groups teams by the simulation's real expected goals, at least 1.8 times the opponent's; "estimated" groups them by the goals the pricer expects, which is all that real matches offer.

| Mean return | Neutral rates | 5 matches of data | 10 matches | 15 matches |
| :-- | --: | --: | --: | --: |
| Strong team (true), attack / defense | +2.30 / +2.36% | +1.12 / +1.15% | +0.80 / +0.83% | +0.58 / +0.61% |
| Weak team (true), attack / defense | -2.35 / -2.26% | -1.17 / -1.18% | -0.86 / -0.87% | -0.65 / -0.67% |
| Strong team (estimated), attack / defense | - | -0.95 / -0.84% | -0.66 / -0.61% | -0.57 / -0.49% |
| Weak team (estimated), attack / defense | - | +0.84 / +0.89% | +0.64 / +0.53% | +0.48 / +0.49% |
| ST / attacking midfield and wide / other MF | -0.07 / +0.01 / +0.08% | -0.04 / +0.02 / +0.07% | -0.03 / +0.02 / +0.07% | -0.03 / +0.02 / +0.07% |
| DF / GK | +0.10 / +0.06% | +0.01 / -0.04% | -0.01 / -0.06% | -0.02 / -0.06% |
| Substitutes | -0.05% | -0.04% | -0.04% | -0.04% |
| 44' to half-time, DF and GK / others | -0.01 / +0.01% | -0.02 / -0.00% | -0.02 / -0.00% | -0.02 / -0.00% |
| 90' to full time, DF and GK / others | +0.00 / -0.01% | +0.00 / -0.00% | -0.00 / -0.00% | +0.00 / -0.00% |
| Eleven men after a red card | -0.09% | -0.07% | -0.09% | -0.07% |

With 15 matches of data, 96% of starters range over 1%, 41% of attackers finish above the base price, and an attacker with exactly one goal averages +5.7%.

This shows that the rules tolerate imperfect inputs. It does not prove fairness on real football.

`scripts/backtestPricing.ts check` prices the tuning season itself. The constants were measured on the same matches, so this finds defects but does not prove fairness either. All checks pass except `buy-below-minus-10`, which has under 30 matches and no verdict.

| Check | Limit | Matches | Mean | 95% interval |
| :-- | --: | --: | --: | --: |
| hold-ST | ±0.30% | 2131 | +0.16% | +0.04% to +0.28% |
| hold-AM | ±0.30% | 2129 | +0.04% | -0.03% to +0.11% |
| hold-CM | ±0.30% | 2131 | +0.02% | -0.04% to +0.07% |
| hold-DF-GK | ±0.30% | 2131 | -0.05% | -0.13% to +0.04% |
| substitutes | ±0.30% | 2131 | -0.05% | -0.08% to -0.01% |
| 44-HT-back | ±0.20% | 2131 | -0.03% | -0.06% to -0.01% |
| 44-HT-front | ±0.20% | 2131 | -0.03% | -0.04% to -0.02% |
| 73-77-back | ±0.20% | 2131 | +0.00% | -0.01% to +0.02% |
| 73-77-front | ±0.20% | 2131 | +0.01% | +0.00% to +0.01% |
| 90-FT-back | ±0.20% | 2131 | -0.07% | -0.09% to -0.06% |
| 90-FT-front | ±0.20% | 2131 | -0.08% | -0.09% to -0.07% |
| after-opponent-red | ±1.00% | 316 | -0.05% | -0.24% to +0.14% |
| buy-below-minus-10 | ±1.00% | 25 | -0.04% | -1.00% to +1.16% |
| hold-above-plus-10 | ±1.00% | 484 | +0.11% | -0.18% to +0.41% |
| strong-attack | ±1.00% | 662 | +0.15% | -0.15% to +0.49% |
| strong-defense | ±1.00% | 662 | -0.02% | -0.33% to +0.30% |
| weak-attack | ±1.00% | 662 | +0.12% | -0.14% to +0.40% |
| weak-defense | ±1.00% | 662 | -0.21% | -0.52% to +0.07% |
| expected-over-0.5 | ±1.00% | 938 | +0.07% | -0.30% to +0.48% |
| booked | ±1.00% | 2063 | -0.06% | -0.12% to +0.00% |

### Known limits

The percentages below were calculated before the tuning.

- **A star's goal is partly priced in.** A forward expected to score over 0.8 goals averages +2.0% with one goal, +9.0% with two, and -4.5% with none. In an extreme case (`teamGoals` 2.4, `goalShare` 0.4, 1-0 win) one goal ends at 0.0%. The goal itself still moves the price +8%.
- **A resolute underdog can beat a scorer.** A defender of that opponent who first concedes at 76' and loses 0-1 ends at +5.9%. Across all 0-1 defeats of clear underdogs the average is +0.3%.
- Removing either effect means paying a known profit to whoever buys stars.
- **Quiet spells remain.** Real extra movement needs the signals under Later.

## Proof on real matches (gate before the switch)

`scripts/backtestPricing.ts` replays finished league matches through the production pricing function.

- **Data:** three completed seasons of the eight supported leagues, about 460 calls at 20 fixtures each. The oldest season tunes every constant; the two newer ones judge the final values once. First confirm that the plan serves those seasons.
- **Collection:** a longer timeout than the app's 8 seconds, with resumable local files that are not committed.
- **No hindsight:** rates use only earlier matches, accumulated from per-match statistics. Compared with them, `/players` for Premier League 2023 has 4.1% more goals, 8.0% more assists, and 2.5% more minutes: a transferred player can have the same season total under each club (12 goals and 2,454 minutes at one club, 12 and 2,453 at the other). Goals differ for 12 of 570 players, assists for 26, minutes for 261.
- **Returns** are measured as a trade: (sale price - buy price) / buy price. An entry after an event uses the price with that event and its revaluation included.
- **Stoppage:** finished matches lack the played length, so the backtest tests the average amounts. The [live day report](../../LIVE_DAY_REPORT.md) has the real lengths of eight matches.

| Check | Limit on the mean |
| :-- | --: |
| 1-4. ST, attacking midfield and wide, other MF, DF and GK: start to full time | +/-0.3% |
| 5. Substitutes, entry to full time | +/-0.3% |
| 6-8. 44' to second-half start; 73' to 77'; 90' to full time | +/-0.2% |
| 9. Eleven-man team, from the price right after the red card to full time | +/-1.0% |
| 10. Entry below -10%; holding above +10% | +/-1.0% |
| 11. Strong-team and weak-team attackers and defenders | +/-1.0% |
| 12. Players expected to score over 0.5 goals; booked players until full time | +/-1.0% |

Teams with fewer than 10 earlier matches and neutral-rate results are reported separately without a limit. Intervals are 95%, resampled by match. A check passes when its interval lies inside the limit and fails when it lies wholly outside. Anything else, and any check with fewer than 30 matches, is inconclusive and goes to the owner with the numbers. A failed check stops the switch.

The result for seasons 2024 and 2025 is in [PRICING_BACKTEST.md](../../PRICING_BACKTEST.md): 19 checks pass and `buy-below-minus-10` is inconclusive. That check alone was then judged once on the unused seasons 2016 to 2022, with the same config and limit, and passes: -0.00% (-0.42% to +0.43%) in 158 matches ([PRICING_BACKTEST_EXTRA.md](../../PRICING_BACKTEST_EXTRA.md)). The fairness gate is complete.

## Scoring data and order safety

### Settled scores

A snapshot is **settled** when its goal events add up to its score. After kickoff, a missing score leaves it unsettled. A goal whose side is unknown is not counted, so the score decides. `resolveMatchFacts` in `src/lib/matchFacts.ts` applies these rules.

- While unsettled (a goal without its scorer event, or a VAR cancellation in progress), prices stay on the last settled snapshot and orders for both teams are halted. The score display still updates, with a `득점 확인 중` label. This prevents buying a known scorer before the event arrives, and avoids guessing which goal was cancelled.
- If this lasts 5 minutes, or the match ends first, the score wins. Missing goals are added without a scorer: team effects only, at the minute first seen. Surplus goals are removed, latest first. A scorer who arrives later takes the added goal closest in time. Orders resume unless the match is over. If the provider corrects its events later, the price follows and a new halt starts.
- The waiting state and the last settled goals, cards, and clock are stored with the match in the database, so every instance sees the same state.
- Any goal added, removed, or reattributed, and any dismissal (red card or second yellow, whichever comes first for a player), starts the existing 30-second halt for both teams. A goal moved to another minute counts as removed and added. A goal that becomes or stops being an own goal, and a red card given to the other team, also start one, although their ids can stay the same. First yellow cards, a red card listed after its second yellow, substitutions, and finished matches start none.

These optional fields of `Match` hold the result (types in `src/types/index.ts`):

| Field | Content |
| :-- | :-- |
| `pricingFacts` | Last settled `scoringTimeline` (listed goals minus ignored ones, plus inferred ones with `isInferred`), `ignoredGoalIds`, `events`, `score`, `clock`; absent until a first response settles |
| `unsettled` | Only while waiting: `sinceMs`, `difference` (score minus goals per side), `seen` (score increases since the stored facts, with their clock), `isScoreMissing` |
| `haltedAtMs` | When a goal or red card last changed the facts of the live match |
| `stoppagePlayed` | Largest stoppage minute seen in each half |

**Which score and clock count**

| Status | Score | Clock |
| :-- | :-- | :-- |
| `1H`, `HT`, `2H` | `goals` | own phase and minute |
| `INT`, `SUSP`, `LIVE`, `ABD` with a minute (no running clock) | `goals` | as stored; without stored facts, `1H` up to minute 45, else `2H` |
| `ET`, `BT`, `P`, `AET`, `PEN` | `score.fulltime`; never `goals`, which can hold extra-time goals | `FT` |
| `FT` | `score.fulltime`, else `goals` | `FT` |
| `AWD`, `WO` | as `FT`, but only if the listed goals agree: an awarded score counts goals that nobody scored, so otherwise the facts stay as stored | `FT` |
| anything else | not read; facts stay as stored and a wait ends | as stored |

After regular time without a score, the stored facts' score counts, but only when nothing is waiting and the listed goals agree with it. Otherwise there is no score: a goal scored since the stored facts is missing in their score and must not be ignored for that.

**Transitions**

| Snapshot | Result |
| :-- | :-- |
| Goals and score agree on both sides | Settled: facts take the goals, cards, and clock |
| They differ | Waiting: stored facts stay whole; `sinceMs` restarts only when `difference` changes |
| Waiting for 5 minutes, or the clock is `FT` | The score wins, then settled. Missing goals are inferred at the clock where each was first seen; for too many, inferred goals go first, then listed ones are ignored, latest first |
| No score, match not finished | Waiting without an end (`isScoreMissing`); the rest of `unsettled` stays as stored |
| No score, match finished | Facts stay as stored, or absent; a wait ends |

**Matching goals with the score.** Each snapshot starts again from the stored facts, per side. The stored goals and `seen` are the goals of the score; each listed goal takes the closest one in time.

- An inferred goal without a listed one still counts, so a new goal does not replace it.
- A listed goal more than 2 minutes later than an inferred goal cannot be its scorer: nobody scores after the score has changed. At 45 and 90 without a stoppage minute the clock stands still, so any stoppage-time goal of that half can.
- An ignored goal comes back only when a stored listed goal leaves the list while the score still has it. A score increase alone is a new goal.

### Scoring timeline

`Match.scoringTimeline` is a separate optional field, because existing consumers price an unknown event type as a goal:

```ts
interface ScoringEntry {
  /** Provider minute, stoppage minute, side, and scorer; not a running number. */
  id: string;
  minute: number;
  extraMinute?: number;
  side: "HOME" | "AWAY"; // the side that gained the goal
  scorerId?: string;
  assistId?: string;
  isOwnGoal?: boolean;
  detectedAt?: number;
}
```

- `ApiMatchEvent` also gains `extraMinute`, and the 95' clamp goes. Minutes 91 to 95 without a stoppage minute are read as 90+1 to 90+5 unless the status is one of extra time or a shootout; every other event after minute 90, and every event with a `Shootout` comment, is left out. The settled check compares against the regular-time score.
- Event facts, counted over all 2,939 fixtures of season 2023 (`src/lib/providers/apiFootballTimeline.ts` reads them this way, and every fixture is then settled):
  - An own goal's `team` is the side that gained it (245 of 245). `normalizeApiFootballEvents` assumes the opposite.
  - Cancelled goals are not listed as goals; a `Var` event reports them.
  - A second yellow is a yellow and a red card, nearly always in the same minute.
  - Stoppage minutes are in `time.extra`, only at 45 and 90.
  - 126 cards have minute -5. They were shown outside the match: all 11 starters with such a red card had already been replaced. They are left out; `normalizeApiFootballEvents` stores them at minute 1.
  - `team` is wrong on 37 cards and substitutions, so the lineup decides the side.
- A live response has `fixture.status.extra`, the current stoppage minute, and at half-time the played length of first-half stoppage. A finished one has null, so the played length is stored while the match is live.
- If a substitution names a benched player as leaving and a player on the pitch as entering, swap them.
- `detectedAt` is inherited from the row stored in the database, not from process memory.

## Freshness

- **Refresh:** a date list and the details in it have separate ages. Every 18 seconds, when somebody asks, the details of the matches that can change now are requested by id (`/fixtures?ids=`, 20 per call): running ones, and those whose kickoff has passed or is within 60 seconds (`src/lib/providers/refreshPlan.ts`). That answer carries status, score, events, and lineups. 18 is a little under the browser's 20: with 20 on both sides, a poll that arrives a moment early would get the old answer. The full date list is requested every 5 minutes, and the one of the previous day only while something in it can change. A new list brings the details of its matches along, except for those that start in more than 2 hours, are called off, or have no time yet: a detail has nothing to add then, and is loaded when somebody opens the match. At most two details are written at once, because each write holds a database connection. New details also go into the stored list, so its other readers need no change.
- **Budget:** at most 200 calls per hour for each group of 20 live fixtures and 12 for the list, so 14 hours cost about 3,000 to 5,800 of the 7,500 daily calls. Below 1,500 remaining calls the interval is 35 seconds; below 500, 60 seconds with live orders paused; at 0, one call is tried every 20 minutes, because only an answer can show that the provider gave new calls. The provider sends the number for the whole account with every answer. Each instance keeps it and stores it in one database row (`api_provider_quotas`), which the others read at most every 10 seconds before they decide on a call or an order, so a new instance knows it before its first call. Answers can overtake each other and clocks differ, so of two numbers less than 5 minutes apart on one UTC day the smaller one stays, unless the larger one has at least 1,000 more calls and is not older (`replacesQuota`). While that storage fails, each instance goes on with its own number. Answers in the first two minutes of a UTC day are not counted, because the provider may still report the day before. After a refusal (429) lists, details, and the refresh for orders pause for a minute, or for five when the day is used up.
- **Real data age:** each match stores `detailFetchedAtMs`. Reusing a stored detail in a new date list must not make it look new. A write older than the stored one is ignored, including in `patchFixtureInCachedDates`. A match without a detail is as old as its list. A new list reuses a detail only while both show the same `providerStatus` and score. A finished date list is kept for good only when every match has its detail.
- **Parallel instances:** `fixtureCacheRepository.ts` reads and writes a PostgreSQL row under an advisory lock on its cache key and gives up after waiting 3 seconds. When a detail cannot be stored, the instance continues the last known `pricingFacts`, `unsettled`, and `haltedAtMs` in its memory, so that the match keeps its price and its halt, and does not put them into the stored lists, where the match goes on with its last stored facts. The detail is requested again within 5 minutes, also for a finished match. A match without known facts gets none. A running match without facts never replaces the facts of the same match in a list; it takes them over together with their `detailFetchedAtMs`, so an order still asks for newer data (`keepMatchFacts` in `matchSync.ts`).
- **Client fields:** a client gets the settled facts without `ignoredGoalIds`, `stoppagePlayed`, and the rates, so it can compute the server's price. `unsettled`, `haltedAtMs`, `detailFetchedAtMs`, and `providerStatus` stay on the server; the client gets `isScoreSettling` and ages instead of times: `dataAgeMs` (the detail) and, during a halt, `haltAgeMs` (`toClientMatch` in `matchFacts.ts`).
- **States without a running clock:** `INT`, `SUSP`, and an `ABD` with a minute are `LIVE` with `rawStatus` `SUSPENDED` (`경기 중단`), so the last price stays; they are refreshed as rarely as an upcoming match. `ET`, `BT`, and `P` keep their own `rawStatus` (`연장전`, `연장 휴식`, `승부차기`).
- **Orders:** the verifier reads the stored fixture, not process memory (`ApiFootballProvider.fetchFreshFixtureDetail`). From 60 seconds before the scheduled kickoff, a fixture over 20 seconds old is refreshed first, even if it still reads as upcoming. If that fails, the order is rejected with `503 QUOTE_STALE` and the message `실시간 시세를 갱신하고 있습니다. 잠시 후 다시 시도해주세요.` The same answer covers an interrupted match (`INT`, `SUSP`, `ABD`), fewer than 500 known remaining calls, and every player while no match list of today is stored. A requested fixture is loaded only when a stored list or detail knows it, because any other number would cost a call; an unknown one is ignored. The same holds for `GET /api/matches?fixtureId=`, which also requires a supported league (`fetchKnownFixtureDetail`). A waiting score gives `422 SCORE_UNSETTLED`. A player's running match sets the price, and without one a finished match of today closes trading, whichever match the request names; otherwise a postponed or later fixture would trade the player at the base price. It is looked up in the list of today, among the matches of yesterday that are live or kicked off within 4 hours (finished ones too), and in the list of tomorrow from 60 seconds before midnight, each time in the newer of list and detail. Demo matches and demo players (`pitch-*`, lineup-only `p-*`) are refused while real matches are used. The ledger stores the player under the id of the lineup entry (`canonicalPlayerId`), whichever alias the request uses.
- **Clock:** client and server advance the minute from `detailFetchedAtMs`, not from when the client received it. The client reckons it as its own receive time minus `dataAgeMs`, so a wrong device clock changes nothing. A response known to be older than the newest one received changes nothing on the client, neither the match nor the prices.
- **Events ahead of the clock:** the provider can list a goal or card a minute or two before its clock shows that minute, or while `extra` is missing. Once settled, events of the running half count at once (`includeAhead` in `createMatchPricer`). The slots after the clock carry no drift, and clean sheets keep the value of the clock. A price for a given `clock` (rankings at the end of a league, backtest) leaves such events out.
- **Order screen:** `득점 확인 중` stands beside the score, and as the reason above the disabled order button, while `isScoreSettling` is true. Only the server fills orders: without a readable answer the order counts as failed, and the client reloads the wallet, because the server may have filled it.
- **Client polling:** 20 seconds after the last request, through the existing `GET /api/matches`, while the tab is visible and a match is live or from a minute before its kickoff to four hours after (`pollTodayMatches`). A tab that is shown again asks at once. An answer without real matches (no network, `*_FALLBACK`) never replaces real matches on the screen. League rankings keep their own interval of 60 seconds.
- A separate live endpoint and a refresh lease between instances are added only if measurements show a need.

## Code structure

New pure module `src/lib/matchPricing.ts`:

```ts
priceMatchPlayer(input: {
  match: Match; // carries `pricingRates` and `scoringTimeline`
  player: { id: string; name: string; englishName?: string; position: Position };
  basePrice: number;
  clock: { phase: "PRE" | "1H" | "HT" | "2H" | "FT"; minute: number; stoppageMinute?: number };
  asOfMs?: number; // ignores events and goals detected later
}): { currentPrice; minuteReturns; events; onPitch; isFinal }
```

**Rates travel on the match.** `attachPricingRates` attaches the stored rates as `Match.pricingRates`, as `attachListedBasePrices` does for base prices. The matches API, order verifier, and league valuation all use it. An absent field means neutral rates; `areRatesUnknown` means that they could not be read, and then the match has no price.

**One price source.** `createMatchMarket` in `src/lib/matchMarket.ts` decides which goals, minute, and side count, and gives a player's prices, events, and price history. It returns null when a match cannot be priced now; the caller then keeps its price. No other code calls the pricer for a real match.

| File | Change |
| :-- | :-- |
| `matchPricingConfig.ts` (new) | Every v3 number, beside the current weights until the switch |
| `orderGate.ts`, `marketTick.ts`, `utils/tier.ts` | +/-30% limit, final-price rule, no volatility multiplier |
| `matchRates.ts`, `seasonTotals.ts`, `fixtureRates.ts` (new), `db/schema.ts`, `radarRefreshService.ts` | Rate formulas, season totals, `fixture_pricing_inputs`, fixture records |
| `ApiFootballProvider.ts`, `fixtureCacheRepository.ts`, `matchSync.ts`, `loadMatchesForDate.ts` | Timeline, stoppage minutes, regular-time close, freshness |
| `syncMatchPlayers.ts`, `realMatchPlayers.ts` (new) | Price every live match, also at 0-0; the halt of a match reaches every player of both teams |
| `marketSlice.ts`, `orderPriceVerifier.ts`, `historicalMatchPricing.ts`, `leagueValuationService.ts` | Take prices from `createMatchMarket` |
| `TradeBottomSheet.tsx`, `MatchTimelineChart.tsx`, `FullScreenCandleChartModal.tsx` | Read the same series (`playerChart.ts`); no invented wicks or past days for real matches. Every candle length shows the whole match |
| `TopAssetHeader.tsx` | For real matches, show time since the last update instead of a random countdown |
| `TradeBottomSheet.tsx`, `PlayerOrderPanel.tsx`, and other screens naming the limit | Read it from one constant; `orderAvailability.ts` gives every form the same reason for a refused order |
| `simulateBalance.ts`, `backtestPricing.ts` (new) | Run the production function |

Live charts default to a line, because flat candles look broken in quiet spells. `marketPricingSpec.ts` keeps labels and base prices; its event rates remain only for the demo path. `resolvePlayerQuote` stays the only quote entry point for UI and orders.

## Rollout

Live prices change only in phase 5.

1. **Engine and response samples:** `matchPricing.ts`, `matchRates.ts`, simulator, unit tests, real API samples.
2. **Backtest:** run the gate. Stop here if it fails.
3. **Season data:** load all eight supported leagues, store fixture rates.
4. **Safe data:** scoring timeline, settled scores, stored halt times, data age, order freshness.
5. **Switch:** move every consumer in one commit and update the price rules in `CLAUDE.md`. First confirm that no league is active. Consumers with static `p-*` players resolve the player's team first and search only that side's lineup, so namesakes cannot be mixed up; `findPlayerSide` searches the home side by name first and must not be copied.
6. **Faster refresh:** 20-second refresh and polling, shared call budget.
7. **Live check:** one real match day: calls, response size, delay from goal to price, settled time, `409` and `503` rates, client-server price differences.

At the switch, unsold holdings in default wallets are revalued; cash, past trades, and finalized leagues do not change. From phase 5 until the public league design ships, the server rejects creating public leagues and the form offers only private ones. Public leagues then use only fixtures with match rates where both teams have at least 10 league matches.

## Other verification

- Unit tests: reference values; every weight; rates for a scoreless team, a team without matches, a missing star, and a 4-2-3-1; a star substitute, with shares always adding up to 0.97; booked player and second yellow; one, two, and stoppage-time red cards; short and long stoppage; own goal; unsettled goal, surplus goal, timeout, and full time while unsettled; an upcoming match past its kickoff; VAR cancellation followed by a new goal; stoppage order; extra time; limit; half-time.
- Agreement test: one fixture gives the same price through client sync, order verifier, past-match snapshot, and league valuation at several minutes, also after season statistics change.
- Cold-instance test: a new process keeps the original halt time and call budget.
- Existing tests that assert old rates change to v3 values. No assertion is dropped.
- Browser check at 375x812 and 1440x900 with zero console errors.

## Later

- **Shots, key passes, and saves** as small live signals to fill quiet spells, after a measurement shows how often the API updates and corrects them. They must pass the same backtest.
- **Previous-season totals** as the starting point for early-season rates.

## Owner decisions

1. Widen the price limit from +/-15% to +/-30%.
2. Accept that a star's expected goals are priced in (see Known limits).
3. Close public league creation from phase 5 until the public league design ships.

## Left to the builder

- Internal function split, test layout, table column names, and backtest report format.
