# Live day report

One match evening measured with `scripts/measureLiveDay.ts` for [live pricing v3](superpowers/specs/2026-12-28-live-pricing-v3-design.md). Verdict: **all three targets met**.

| Target | Result |
| :-- | :-- |
| No price difference between screen and order without a change of minute or event | 0 differences in 3,372 orders; 2,691 filled at exactly the shown price |
| Under 2% of orders refused with `503` | 0 |
| At most 250 API calls per hour with up to 20 matches | 194 per hour (338 calls in 105 minutes) with up to 8 live matches |

## Setup

- 2026-12-30, 20:32 to 22:17 UTC: 315 polls, one every 20 seconds, none failed or stale.
- The code was commit `4e0e8c1` without two of its details, which change no price: decoding `&apos;` in names of live lineups, and a shared helper for a device clock that was set back. The shared number of remaining calls (`api_provider_quotas`) came later and needs a database.
- Eight live matches: seven of the Premier League and Estoril against Alverca. Five had kicked off at 19:30 UTC and three at 20:15, so no kickoff was watched, and only the second half of the five.
- A development server on one computer with the real feed and without a database, so every player had neutral rates instead of stored ones.
- Each poll loaded the match list, priced the players with the store's code, and sent two orders for each live match: the biggest riser and the biggest faller, 53 players in all. All orders were purchases of one share. Selling was only checked by hand, in Chrome.

## Orders

| Screen | Server | Orders |
| :-- | :-- | --: |
| Open | Filled at the shown price | 2,691 |
| Halted after a goal or red card | `422 ORDER_GATE_REJECTED` | 103 |
| `득점 확인 중` | `422 SCORE_UNSETTLED` | 34 |
| `매도만 가능` | `422 ORDER_GATE_REJECTED` | 544 |

- The server never refused an order that the screen allowed, and never filled one that the screen refused. There was no `409` and no `503`.
- The 544 refusals belong to ten players who had been replaced or sent off. Their price is final, and as the biggest risers or fallers they were picked in every poll, so the count says nothing about how often a user meets this refusal.

## Goals

The scoreboard changed 20 times: 19 goals and one goal taken back. Times have steps of 20 seconds, the pace of the polls, and start when the scoreboard shows the goal. How long the provider takes after the real goal was not measured.

| From scoreboard to price | Changes |
| :-- | --: |
| Same poll | 11 |
| 20 seconds | 2 |
| 40 seconds | 6 |
| 60 seconds | 1 |

- Nine changes went through `득점 확인 중`, 340 seconds in all. Every change was priced.
- Crystal Palace against Bournemouth: a goal shown at 20:48:21 was taken back at 20:49:41. The two orders of every poll were refused from the first sight of the goal until the halt after the correction ended at 20:51:01, so none was filled at a price that contained the goal.

## Calls and size

- Calls are those of the whole account, manual checks in the browser on the same server included. The number fits one call for the details at each poll and one for the list every 5 minutes. More viewers of one server do not add calls; more than 20 matches at once, or several server instances, do.
- The match list had a median of 214 kB and at most 258 kB; the last one was 27 kB with gzip.
- A load took 0.4 seconds in the median and 0.8 at the 95th percentile. Two loads in the first three minutes took 8.9 and 3.6 seconds; the cause is unknown, and it did not happen again.

## Stoppage time

The largest stoppage minute seen, which is what drift uses. The config assumes 3 and 6 minutes on average.

| Half | Matches | Minutes | Average |
| :-- | --: | :-- | --: |
| First | 3 | 2, 2, 9 | 4.3 |
| Second | 8 | 4, 4, 4, 4, 5, 5, 7, 7 | 5.0 |

Eight matches are too few to judge the config, which stays as it is.

## Not measured

- Stored rates in a live match, Supabase, several server instances, Vercel, and a phone.
- Orders for players between the biggest riser and the biggest faller, kickoffs, extra time, and interrupted matches.
- How often the provider updates and corrects shots, key passes, and saves.
