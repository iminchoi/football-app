# PitchTrade

[한국어](README.md) | [日本語](README.ja.md) | **English**

A web app for trading football players like stocks. Goals, assists, cards, and goals conceded move each player's price while the match is being played.

Trading uses virtual points (PT) only. Points cannot be bought or cashed out.

![Match screen: a formation with a live price on every player, next to the order panel and price chart](docs/images/readme/match.webp)

**Status:** in development, not deployed yet. The interface is in Korean. Screenshots show the built-in demo data.

## Features

- **Live match trading**: pick a player from the formation, read the price chart with event markers, and order from the same screen.
- **Market**: rank and filter players by price change, position, and competition.
- **Friend leagues**: join by link or 6-character code. Everyone starts with a separate 100,000 PT wallet, and the ranking follows live matches.
- **Player details**: season summary and a six-axis radar comparing a player with others in the same position and league.
- **Squad feed, follows, and kickoff reminders**: in-app notifications, plus optional browser push.

![Market screen: highlighted players, today's matches, and a list of players sorted by price change](docs/images/readme/chart.webp)

## How prices work

A player's return is the sum of their match events minus what a starter in that position is expected to earn against that opponent. The expected part is deducted gradually over the minutes played.

| Event | Price impact |
| --- | --- |
| Goal | +6% to +12% by match situation; +2%p for defenders and goalkeepers |
| Assist | +4.5% |
| Yellow / red card | -2.5% / -15% |
| Team concedes | -1.5% for defenders and goalkeepers, -1.3% for others |

All weights are in [`weights.ts`](src/lib/weights.ts). Trading follows three rules, enforced in [`orderGate.ts`](src/lib/orderGate.ts):

- **Price limits**: ±15% from the base price. Buying stops at the upper limit and selling at the lower one.
- **Circuit breaker**: orders pause for 30 seconds after a goal, red card, or penalty is detected.
- **Match state**: players trade at the base price before kickoff, at the live price during the match, and not at all after full time.

## Problems solved

### Buying strong teams was too profitable

Rewarding events alone favors players who are expected to do well. Deducting the expected return removes that advantage. A simulation made for v2.5 compared the engine without the deduction (v2.3) and with it (v2.5):

| Starters, 5 seeds × 1,000 matches | v2.3 | v2.5 | Target |
| --- | ---: | ---: | ---: |
| Average return | +0.73% | -0.16% | within ±0.5% |
| Largest gap between positions | 1.34%p | 0.25%p | at most 1.0%p |

Expected rates are set per position, not per player, so an exceptional player can still beat the average.

### The browser cannot be trusted with prices

A modified request could claim an old price or a match that has not started. The server therefore [recomputes the price and match state](src/lib/orders/orderPriceVerifier.ts) from its own match data and rejects orders outside a small tolerance. Each order also carries an idempotency key, so a retry is not filled twice.

### Incomplete data would distort player comparisons

One missing page of player statistics shifts every percentile in a league. A refresh is [saved only when the whole league arrives](src/lib/radarRefreshService.ts); otherwise the previous data stays. Players with too few minutes get no radar instead of an estimate. See the [radar rules](docs/RADAR_PERCENTILE_RULES.md).

## Run locally

Demo mode needs no API key or database. Use Node.js 22.6 or newer, which the test command requires.

```bash
git clone https://github.com/iminchoi/football-app.git
cd football-app
npm install
npm run dev
```

Open <http://localhost:3000>. Without `.env.local`, the app shows demo matches and keeps data in memory, the browser, or local files. To place orders, sign up in the app with any ID and password; the account stays in your browser.

For real matches and persistent accounts, copy `.env.example` to `.env.local` and replace every placeholder you use; delete the rest. The [deployment guide](docs/DEPLOYMENT.md) explains each variable, the database setup, and scheduled jobs.

## Checks

```bash
npx tsc --noEmit --incremental false
npm run lint
node --experimental-strip-types --test tests/*.test.ts
```

The next pricing rules (v3) are not used by the app yet. Two scripts check that they are fair. The simulator prices synthetic matches in about 30 seconds:

```bash
node --experimental-strip-types scripts/simulateBalance.ts --matches=2000 --seeds=5
```

The backtest uses real matches. `collect` downloads past seasons into `.cache/backtest`; it needs `API_FOOTBALL_KEY` in `.env.local` and about 460 API calls. `check` tests the rules on the downloaded 2023 season:

```bash
node --experimental-strip-types scripts/backtestPricing.ts collect
node --experimental-strip-types scripts/backtestPricing.ts check
```

The final judgements ran once each. Their results are in the reports for [seasons 2024 and 2025](docs/PRICING_BACKTEST.md) and [seasons 2016 to 2022](docs/PRICING_BACKTEST_EXTRA.md).

## Tech stack

| Area | Tools |
| --- | --- |
| App | Next.js 15 (App Router), React 19, TypeScript, Tailwind CSS 3 |
| State and charts | Zustand, Lightweight Charts, Recharts |
| Data and sign-in | Supabase (PostgreSQL, Auth), Drizzle ORM |
| Match data | API-Football, with Football-Data.org as fallback |
| Notifications | Web Push |

## Project layout

```text
src/app/          Pages and API routes
src/components/   Match, market, portfolio, league, and player UI
src/lib/          Price engine, order checks, data providers, repositories
src/store/        Client state (Zustand)
src/db/           Database schema
scripts/          Pricing simulator and backtest, data loading, SQL migrations
tests/            Tests (node:test)
```

Current progress and known issues are in [STATUS.md](STATUS.md).
