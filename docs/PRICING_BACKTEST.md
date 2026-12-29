# Pricing backtest

Written by `scripts/backtestPricing.ts judge`, which runs only once. Verdict: **INCONCLUSIVE**

Regular-season matches of seasons 2024 and 2025 (start years) in the eight leagues of `RADAR_SUPPORTED_LEAGUES`. The config below was fixed before; these seasons must not be used to change it and be judged again. The checks and limits are explained in the [design](superpowers/specs/2026-12-28-live-pricing-v3-design.md).

Replayed 5831 matches; skipped {"lineup":0,"unsettled":0,"not-regular":31}.
Starters ranging over 1%: 95.6%. Median attacker: -0.8%. Attackers above the base price: 40.9%.

## Judged: both teams with at least 10 earlier matches

| Check | Limit | Samples | Matches | Mean | Low | High | Verdict |
| :-- | --: | --: | --: | --: | --: | --: | :-- |
| hold-ST | ±0.30% | 10333 | 4267 | +0.02% | -0.06% | +0.09% | PASS |
| hold-AM | ±0.30% | 20629 | 4262 | +0.09% | +0.05% | +0.14% | PASS |
| hold-CM | ±0.30% | 22206 | 4267 | +0.11% | +0.07% | +0.15% | PASS |
| hold-DF-GK | ±0.30% | 40442 | 4267 | -0.03% | -0.09% | +0.03% | PASS |
| substitutes | ±0.30% | 37887 | 4267 | -0.06% | -0.08% | -0.04% | PASS |
| 44-HT-back | ±0.20% | 40530 | 4267 | -0.00% | -0.02% | +0.01% | PASS |
| 44-HT-front | ±0.20% | 53188 | 4267 | -0.02% | -0.03% | -0.02% | PASS |
| 73-77-back | ±0.20% | 40925 | 4267 | +0.00% | -0.00% | +0.01% | PASS |
| 73-77-front | ±0.20% | 52600 | 4267 | +0.01% | +0.01% | +0.02% | PASS |
| 90-FT-back | ±0.20% | 41646 | 4267 | -0.04% | -0.05% | -0.03% | PASS |
| 90-FT-front | ±0.20% | 51779 | 4267 | -0.10% | -0.11% | -0.09% | PASS |
| after-opponent-red | ±1.00% | 6745 | 613 | -0.07% | -0.22% | +0.09% | PASS |
| buy-below-minus-10 | ±1.00% | 129 | 45 | +0.62% | -0.08% | +1.42% | INCONCLUSIVE |
| hold-above-plus-10 | ±1.00% | 2251 | 1000 | -0.10% | -0.27% | +0.07% | PASS |
| strong-attack | ±1.00% | 4721 | 1290 | +0.09% | -0.11% | +0.30% | PASS |
| strong-defense | ±1.00% | 6156 | 1290 | -0.16% | -0.37% | +0.05% | PASS |
| weak-attack | ±1.00% | 4539 | 1288 | +0.13% | -0.05% | +0.31% | PASS |
| weak-defense | ±1.00% | 6182 | 1288 | +0.01% | -0.21% | +0.23% | PASS |
| expected-over-0.5 | ±1.00% | 1836 | 1577 | -0.04% | -0.36% | +0.25% | PASS |
| booked | ±1.00% | 16015 | 4104 | -0.05% | -0.10% | -0.00% | PASS |

## Early season: the other matches

| Check | Limit | Samples | Matches | Mean | Low | High | Verdict |
| :-- | --: | --: | --: | --: | --: | --: | :-- |
| hold-ST | - | 3727 | 1564 | +0.08% | -0.06% | +0.21% | - |
| hold-AM | - | 7607 | 1562 | +0.15% | +0.06% | +0.23% | - |
| hold-CM | - | 8128 | 1564 | -0.01% | -0.08% | +0.06% | - |
| hold-DF-GK | - | 14891 | 1564 | -0.12% | -0.21% | -0.02% | - |
| substitutes | - | 14251 | 1564 | -0.08% | -0.12% | -0.05% | - |
| 44-HT-back | - | 14897 | 1564 | -0.01% | -0.04% | +0.01% | - |
| 44-HT-front | - | 19436 | 1564 | -0.03% | -0.04% | -0.02% | - |
| 73-77-back | - | 15075 | 1564 | +0.00% | -0.01% | +0.01% | - |
| 73-77-front | - | 19162 | 1564 | +0.01% | -0.00% | +0.01% | - |
| 90-FT-back | - | 15326 | 1564 | -0.03% | -0.04% | -0.02% | - |
| 90-FT-front | - | 18851 | 1564 | -0.10% | -0.11% | -0.09% | - |
| after-opponent-red | - | 2992 | 272 | +0.13% | -0.11% | +0.34% | - |
| buy-below-minus-10 | - | 127 | 26 | -0.29% | -1.45% | +1.12% | - |
| hold-above-plus-10 | - | 861 | 368 | +0.57% | +0.27% | +0.82% | - |
| strong-attack | - | 927 | 253 | +0.17% | -0.33% | +0.64% | - |
| strong-defense | - | 1222 | 253 | +0.41% | -0.10% | +0.89% | - |
| weak-attack | - | 895 | 253 | -0.30% | -0.69% | +0.12% | - |
| weak-defense | - | 1239 | 253 | -0.37% | -0.86% | +0.17% | - |
| expected-over-0.5 | - | 451 | 399 | +0.19% | -0.42% | +0.84% | - |
| booked | - | 6472 | 1529 | -0.17% | -0.24% | -0.09% | - |

## Neutral rates: all matches priced without team and player records

| Check | Limit | Samples | Matches | Mean | Low | High | Verdict |
| :-- | --: | --: | --: | --: | --: | --: | :-- |
| hold-ST | - | 14060 | 5831 | -0.00% | -0.07% | +0.07% | - |
| hold-AM | - | 28236 | 5824 | +0.15% | +0.11% | +0.19% | - |
| hold-CM | - | 30334 | 5831 | +0.07% | +0.04% | +0.11% | - |
| hold-DF-GK | - | 55333 | 5831 | +0.05% | -0.01% | +0.10% | - |
| substitutes | - | 52138 | 5831 | -0.08% | -0.10% | -0.06% | - |
| 44-HT-back | - | 55427 | 5831 | +0.00% | -0.01% | +0.02% | - |
| 44-HT-front | - | 72624 | 5831 | -0.03% | -0.03% | -0.02% | - |
| 73-77-back | - | 56000 | 5831 | +0.01% | -0.00% | +0.01% | - |
| 73-77-front | - | 71762 | 5831 | +0.01% | +0.01% | +0.01% | - |
| 90-FT-back | - | 56972 | 5831 | -0.03% | -0.04% | -0.03% | - |
| 90-FT-front | - | 70630 | 5831 | -0.10% | -0.11% | -0.10% | - |
| after-opponent-red | - | 9737 | 885 | +0.06% | -0.05% | +0.20% | - |
| buy-below-minus-10 | - | 340 | 78 | -0.22% | -0.84% | +0.45% | - |
| hold-above-plus-10 | - | 3446 | 1467 | +0.36% | +0.22% | +0.50% | - |
| strong-attack | - | 5648 | 1543 | +2.49% | +2.30% | +2.69% | - |
| strong-defense | - | 7378 | 1543 | +2.49% | +2.30% | +2.69% | - |
| weak-attack | - | 5434 | 1541 | -2.20% | -2.36% | -2.04% | - |
| weak-defense | - | 7421 | 1541 | -2.57% | -2.77% | -2.36% | - |
| expected-over-0.5 | - | 2287 | 1976 | +2.63% | +2.36% | +2.91% | - |
| booked | - | 22487 | 5633 | -0.12% | -0.16% | -0.08% | - |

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
