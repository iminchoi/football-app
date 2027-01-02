# Pricing backtest

Written by `scripts/backtestPricing.ts judge-extra`, which runs only once. Verdict: **PASS**

Regular-season matches of seasons 2016, 2017, 2018, 2019, 2020, 2021 and 2022 (start years) in the eight leagues of `RADAR_SUPPORTED_LEAGUES`. Only `buy-below-minus-10` decides, because [seasons 2024 and 2025](PRICING_BACKTEST.md) had too few such trades for a verdict; their samples are not added here. The config is the one printed there. Whatever the verdict, this check is not judged again on more seasons or other leagues with the same config. The other checks are shown without a verdict: these seasons had shorter stoppage time and mostly three substitutions, so the config, measured on season 2023, fits them less well. That also limits the deciding check. The checks and limits are explained in the [design](superpowers/specs/2026-12-28-live-pricing-v3-design.md).

Replayed 20740 matches; skipped {"lineup":1,"unsettled":14,"not-regular":103}.
Starters ranging over 1%: 96.0%. Median attacker: -0.9%. Attackers above the base price: 40.1%.

## Judged: both teams with at least 10 earlier matches

| Check | Limit | Samples | Matches | Mean | Low | High | Verdict |
| :-- | --: | --: | --: | --: | --: | --: | :-- |
| hold-ST | - | 40272 | 15182 | -0.13% | -0.17% | -0.09% | - |
| hold-AM | - | 65518 | 15161 | -0.04% | -0.07% | -0.01% | - |
| hold-CM | - | 82006 | 15182 | +0.22% | +0.20% | +0.24% | - |
| hold-DF-GK | - | 145966 | 15182 | -0.03% | -0.06% | +0.00% | - |
| substitutes | - | 102647 | 15187 | -0.07% | -0.08% | -0.06% | - |
| 44-HT-back | - | 145810 | 15182 | +0.03% | +0.02% | +0.04% | - |
| 44-HT-front | - | 187779 | 15188 | -0.02% | -0.03% | -0.02% | - |
| 73-77-back | - | 144869 | 15182 | +0.00% | -0.00% | +0.01% | - |
| 73-77-front | - | 187832 | 15188 | +0.01% | +0.00% | +0.01% | - |
| 90-FT-back | - | 145503 | 15182 | -0.00% | -0.01% | +0.00% | - |
| 90-FT-front | - | 186094 | 15188 | -0.03% | -0.04% | -0.03% | - |
| after-opponent-red | - | 26401 | 2400 | -0.11% | -0.18% | -0.04% | - |
| buy-below-minus-10 | ±1.00% | 495 | 158 | -0.00% | -0.42% | +0.43% | PASS |
| hold-above-plus-10 | - | 8294 | 3678 | +0.11% | +0.00% | +0.21% | - |
| strong-attack | - | 16820 | 4805 | +0.09% | -0.04% | +0.21% | - |
| strong-defense | - | 23032 | 4805 | +0.13% | +0.01% | +0.25% | - |
| weak-attack | - | 16199 | 4797 | -0.14% | -0.25% | -0.04% | - |
| weak-defense | - | 23443 | 4797 | -0.14% | -0.26% | -0.02% | - |
| expected-over-0.5 | - | 6340 | 5028 | +0.10% | -0.07% | +0.28% | - |
| booked | - | 58092 | 14570 | -0.11% | -0.13% | -0.08% | - |

## Early season: the other matches

| Check | Limit | Samples | Matches | Mean | Low | High | Verdict |
| :-- | --: | --: | --: | --: | --: | --: | :-- |
| hold-ST | - | 14658 | 5549 | -0.16% | -0.23% | -0.09% | - |
| hold-AM | - | 24189 | 5543 | -0.08% | -0.13% | -0.03% | - |
| hold-CM | - | 29530 | 5549 | +0.20% | +0.17% | +0.24% | - |
| hold-DF-GK | - | 53657 | 5549 | +0.00% | -0.05% | +0.06% | - |
| substitutes | - | 37459 | 5552 | -0.09% | -0.11% | -0.07% | - |
| 44-HT-back | - | 53557 | 5549 | +0.04% | +0.02% | +0.05% | - |
| 44-HT-front | - | 68330 | 5552 | -0.03% | -0.03% | -0.03% | - |
| 73-77-back | - | 53277 | 5549 | -0.00% | -0.01% | +0.01% | - |
| 73-77-front | - | 68238 | 5552 | +0.01% | +0.00% | +0.01% | - |
| 90-FT-back | - | 53453 | 5549 | -0.00% | -0.01% | +0.00% | - |
| 90-FT-front | - | 67615 | 5552 | -0.03% | -0.04% | -0.03% | - |
| after-opponent-red | - | 10857 | 987 | -0.11% | -0.23% | +0.00% | - |
| buy-below-minus-10 | - | 291 | 89 | -0.51% | -1.36% | +0.22% | - |
| hold-above-plus-10 | - | 3322 | 1387 | +0.34% | +0.15% | +0.50% | - |
| strong-attack | - | 3192 | 899 | -0.11% | -0.41% | +0.17% | - |
| strong-defense | - | 4341 | 899 | -0.00% | -0.28% | +0.26% | - |
| weak-attack | - | 3096 | 899 | -0.01% | -0.26% | +0.24% | - |
| weak-defense | - | 4412 | 899 | -0.04% | -0.36% | +0.25% | - |
| expected-over-0.5 | - | 1647 | 1375 | -0.32% | -0.63% | -0.01% | - |
| booked | - | 22205 | 5381 | -0.16% | -0.20% | -0.11% | - |

## Neutral rates: all matches priced without team and player records

| Check | Limit | Samples | Matches | Mean | Low | High | Verdict |
| :-- | --: | --: | --: | --: | --: | --: | :-- |
| hold-ST | - | 54930 | 20731 | -0.22% | -0.25% | -0.19% | - |
| hold-AM | - | 89707 | 20704 | -0.02% | -0.05% | +0.00% | - |
| hold-CM | - | 111536 | 20731 | +0.25% | +0.23% | +0.27% | - |
| hold-DF-GK | - | 199623 | 20731 | +0.11% | +0.08% | +0.14% | - |
| substitutes | - | 140106 | 20739 | -0.10% | -0.11% | -0.09% | - |
| 44-HT-back | - | 199367 | 20731 | +0.04% | +0.03% | +0.05% | - |
| 44-HT-front | - | 256109 | 20740 | -0.03% | -0.03% | -0.02% | - |
| 73-77-back | - | 198146 | 20731 | +0.01% | +0.00% | +0.01% | - |
| 73-77-front | - | 256070 | 20740 | +0.01% | +0.00% | +0.01% | - |
| 90-FT-back | - | 198956 | 20731 | -0.00% | -0.01% | +0.00% | - |
| 90-FT-front | - | 253709 | 20740 | -0.04% | -0.04% | -0.03% | - |
| after-opponent-red | - | 37258 | 3387 | -0.06% | -0.12% | +0.01% | - |
| buy-below-minus-10 | - | 1229 | 301 | -0.95% | -1.41% | -0.54% | - |
| hold-above-plus-10 | - | 12899 | 5361 | +0.56% | +0.46% | +0.64% | - |
| strong-attack | - | 20012 | 5704 | +2.57% | +2.45% | +2.69% | - |
| strong-defense | - | 27373 | 5704 | +2.75% | +2.64% | +2.86% | - |
| weak-attack | - | 19295 | 5696 | -2.55% | -2.65% | -2.46% | - |
| weak-defense | - | 27855 | 5696 | -2.64% | -2.76% | -2.53% | - |
| expected-over-0.5 | - | 7987 | 6403 | +2.91% | +2.76% | +3.07% | - |
| booked | - | 80297 | 19951 | -0.16% | -0.19% | -0.14% | - |

## Config

```json
{
  "version": "v3",
  "priceLimit": 0.3,
  "weights": {
    "goal": 0.08,
    "assist": 0.04,
    "teamGoal": 0.01,
    "conceded": -0.02,
    "yellowCard": -0.025,
    "redCard": -0.15
  },
  "cleanSheet": {
    "halfTime": 0.02,
    "minute75": 0.025
  },
  "goalTiming": {
    "firstHalf": 0.4044,
    "firstHalfStoppage": 0.0352,
    "secondHalf": 0.484,
    "secondHalfStoppage": 0.0764
  },
  "averageStoppageMinutes": {
    "firstHalf": 3,
    "secondHalf": 6
  },
  "neutralTeamGoals": 1.4,
  "teamGoalsRange": {
    "min": 0.4,
    "max": 3.2
  },
  "minLeagueMatches": 20,
  "shrinkage": {
    "team": 8,
    "player": 48
  },
  "playerShareOfGoals": {
    "scored": 0.971,
    "assisted": 0.685
  },
  "positionRates": {
    "ST": {
      "goals": 0.388,
      "assists": 0.121,
      "yellowCards": 0.146
    },
    "AM": {
      "goals": 0.204,
      "assists": 0.155,
      "yellowCards": 0.167
    },
    "CM": {
      "goals": 0.0828,
      "assists": 0.0914,
      "yellowCards": 0.253
    },
    "DF": {
      "goals": 0.0431,
      "assists": 0.0493,
      "yellowCards": 0.215
    },
    "GK": {
      "goals": 0.001,
      "assists": 0.00189,
      "yellowCards": 0.0588
    }
  },
  "benchRates": {
    "FW": {
      "goals": 0.401,
      "assists": 0.185,
      "yellowCards": 0.246
    },
    "MF": {
      "goals": 0.186,
      "assists": 0.166,
      "yellowCards": 0.307
    },
    "DF": {
      "goals": 0.0633,
      "assists": 0.102,
      "yellowCards": 0.256
    }
  },
  "cards": {
    "firstHalfShare": 0.351,
    "directRed": 0.00479,
    "bookedRed": 0.0621
  },
  "redCard": {
    "shortHanded": 0.52,
    "opponent": 1.63
  }
}
```
