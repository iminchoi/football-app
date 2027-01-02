# League Wallets Design

## Intent

PitchTrade's core loop is competing with other people while matches are live, not solo trading. Leagues let any group (friends or strangers from an online community) compete from an equal start. A league is created in seconds, joined by link or code, and ranked in real time during matches.

Success: a league link shared in a community brings in players who return for the next match.

## Goals

- Each league member trades with a separate league wallet that starts at the same PT for everyone.
- Create a league, share a link or 6-character code, join with one tap, including from a logged-out state.
- Public league list so strangers can find and join open leagues.
- Live league ranking during matches; result card after the league ends.

## Non-goals (MVP)

- Pro plan, paid features, payments.
- League chat, comments, moderation tools beyond owner kick.
- Squad feed on league wallets.
- Season reset of the default wallet.

## Anti-goals

- Rewards with cash value (gift cards, coupons). Rewards are badges and titles only (gambling-law risk: paid or ranked prizes tied to match outcomes).
- Any change to the frozen v2.5 engine (`weights.ts`, `priceEngine.ts` constants, `orderGate.ts`, `marketTick.ts`, `SimulatedEventsProvider.ts`). Prices come from `resolvePlayerQuote` unchanged; league wallets only scope cash, holdings, and ledger.
- An order accepted against a wallet the session user does not own.
- A ranking that changes after the league ends, or a loss that disappears because a player has no current quote.

## Approaches

1. **Wallet entity (chosen).** New `wallets` table; every user has one `default` wallet plus one `league` wallet per joined league. `holdings` and `ledger_entries` reference `wallet_id`. One order flow for all wallets; future events or season resets add wallets, not code paths. Cost: one-time data migration and a ledger rewrite (see Phases, L1).
2. Nullable `league_id` on `holdings` / `ledger_entries` (null = default). Least migration, but the null special case spreads through every query and unique constraint (Postgres treats NULLs as distinct).
3. Separate league tables and order flow. No risk to existing trading, but duplicates verification, idempotency, and price checks.

Chosen: 1, because multiple wallets become the normal case once leagues are the core feature.

## Data model

- `wallets`: `id`, `user_id` (FK users), `type` (`default` | `league`), `league_id` (FK leagues, null for default), `cash_balance`, `created_at`. Unique `(user_id)` where `type = 'default'`; unique `(user_id, league_id)` for league wallets.
- `leagues`: `id`, `name`, `owner_id`, `invite_code` (6 chars, unique), `visibility` (`public` | `private`), `competition_scope` (`jsonb` array of football competition ids; empty = all), `starting_balance`, `max_members`, `starts_at`, `join_deadline`, `ends_at`, `finalized_at` (null until finalized), `created_at`. No stored status column (see League lifecycle).
- `league_members`: `league_id`, `user_id`, `wallet_id`, `joined_at`, `kicked_at`, `first_fill_at` (null until the member's first filled order in this league), `final_rank`, `final_total_value`, `final_return_pct` (null until finalized). Unique `(league_id, user_id)`.
- `user_badges`: `user_id`, `league_id`, `rank` (1-3), `granted_at`. Unique `(user_id, league_id)`.
- `holdings` and `ledger_entries`: add `wallet_id` (FK wallets). Holdings uniqueness moves from `(user_id, player_id)` to `(wallet_id, player_id)`. Keep `user_id` for existing queries and auditing.

## Migration

Production holds a single owner account, so the migration runs once with the L1 deploy; no dual-write phase. Existing data (cash, holdings, ledger) must be preserved.

1. Take a Supabase backup.
2. In one SQL transaction: create `wallets`, `leagues`, `league_members`, `user_badges`; add `wallet_id` to `holdings` and `ledger_entries`; insert a default wallet per user with `cash_balance = users.cash_balance`; set `wallet_id` on all existing rows; add NOT NULL; replace the holdings unique key `(user_id, player_id)` with `(wallet_id, player_id)`.
3. Check: no NULL `wallet_id`, and each default wallet's cash equals `users.cash_balance`.
4. Deploy code that reads and writes wallets only. Signup (`ensureUser`) creates the default wallet. `users.cash_balance` is no longer written; dropping it is a separate later change.

## Order rules (server, `POST /api/orders`)

- Request carries `walletId` (optional; absent = caller's default wallet), validated in `src/lib/validation/apiSchemas.ts`.
- Inside the same DB transaction that moves cash and holdings, load the wallet with `FOR UPDATE` and reject unless `wallet.user_id === session user id`. Also applies in local demo auth mode.
- League wallets additionally require: member not kicked, league active (now within `starts_at`..`ends_at`), player within `competition_scope`. Rejections return Korean `message` fields.
- The first filled league order sets `league_members.first_fill_at` in the same transaction.
- Idempotency keys stay per user. A replayed key with the same `walletId` returns the original result; with a different `walletId` it is rejected with `409`.
- `adjustCash` and `resetUser` (admin and demo reset) act on the default wallet only; they never touch league wallets.
- `GET /api/orders` and `GET /api/portfolio` take `walletId` with the same ownership check; absent = default wallet, so existing callers keep their behavior.
- Logic lives in `src/lib/auth/apiAuthService.ts` / `src/lib/repositories/ledgerRepository.ts`; routes stay thin.

## League lifecycle

- Status is derived from timestamps, never stored: before `starts_at` = recruiting (join only, no trading); `starts_at`..`ends_at` = active (trade; join only until `join_deadline`); after `ends_at` = ended. `ends_at` is a hard stop, including mid-match.
- Creator sets name, visibility, duration preset (this matchday / 1 week / custom up to the season), competition scope, max members (default 50). Starting balance is fixed at 100,000 PT, the same as a new default wallet; current listed base prices reach roughly 18,000 PT, so a smaller balance cannot hold a diversified squad.
- `join_deadline` defaults to `starts_at`. The owner may move it later, but no later than the midpoint of `starts_at`..`ends_at`, so nobody joins in the final stretch to sit on an untouched balance.
- Ranking eligibility: only members with `first_fill_at` set are ranked and can earn badges. Members with no fills are listed below the ranking as "거래 없음".
- Ranking metric: wallet total value = cash + holdings valued at the ranking price (below). Ties broken by earlier `first_fill_at`.
- Ranking price for a holding: the live quote from the server quote path used by `orderPriceVerifier` when the player's fixture is live; otherwise the closing price of the player's latest finished fixture in `fixtures_cache`; otherwise the listed base price (`player_listings`). Never the wallet's own traded price.
- Finalization: the existing 5-minute cron (`/api/cron/kickoff-notifications`, or a sibling route on the same schedule) finalizes every league whose `ends_at` has passed and `finalized_at` is null. Reading an ended, unfinalized league also triggers finalization as a fallback (for example when the scheduler is down). Either path values holdings at prices as of `ends_at`: a fixture that kicked off after `ends_at` is ignored, and a fixture live at `ends_at` uses its price at that minute, and an interrupted one that of its last settled minute. While the fixture that prices a held player waits for a settled score or lacks the data for a price, the league stays unfinalized (`LeagueValuationPendingError`): readers see the live ranking, the cron requests that fixture (`pendingMatchRefresh.ts`) and ranks again, and otherwise its next run does. This depends on the historical closing-price helper from UX-3 (STATUS.md), which ships first.
- Finalization writes `final_rank`, `final_total_value`, `final_return_pct` for every member, grants top-3 `user_badges`, sets `finalized_at`, and makes all league wallets read-only. Ended leagues always render from these stored values, never from live prices.
- Creating a league also joins the owner in the same transaction (a `league_members` row and a league wallet); the owner counts toward both per-user limits.
- Join runs in one transaction: lock the `leagues` row with `FOR UPDATE`, count members with `kicked_at IS NULL`, and reject when the count has reached `max_members`, so concurrent joins cannot exceed the cap.
- Owner can kick members; a kicked member's wallet freezes and drops from the ranking. A kicked user cannot rejoin the same league (`403`, Korean message). The owner cannot kick themself (`400`), so no league is left without an owner.

## Limits

- Per user: at most 3 leagues they own that have not ended, and at most 10 joined leagues that have not ended. Rejections return Korean messages.
- League creation and join are rate-limited per user (exact values left to the builder).

## Locking

- Orders, kick, and finalization each lock wallet rows with `FOR UPDATE`. Any operation that locks more than one wallet (finalization) locks them in `wallets.id ASC` order to avoid deadlocks with concurrent orders and kicks.

## Client

- No wallet switcher in the global header (`TopAssetHeader.tsx` has no width left at 375 / 1024 / 1280px; see docs/MISTAKES.md, header width budget).
- Wallet selector at the top of the order panels (`PlayerOrderPanel`, `TradeBottomSheet`), showing the wallet name and its cash.
- A thin active-wallet bar under the header, shown only while a league wallet is active, naming the league and offering a one-tap return to "기본".
- The active wallet id lives in the store and is sent with every order. The store keeps holdings, cash, and transactions keyed by wallet id, so switching wallets does not overwrite the default wallet's data.
- Squad feed (`SquadFeedTabView.tsx`) always reads the default wallet's holdings and transactions, regardless of the active wallet.
- Navigation: leagues live on a separate `/leagues` page (list, create, detail), not a fifth bottom tab. Entry points: a link in the squad tab, the account menu, and a small "친구 리그" chip at the top of the matches tab near the date bar (must fit 375px without wrapping).
- Invite link `/leagues/join/<CODE>`: a logged-out visitor sees the league preview, logs in through `AuthModal` (email or Google OAuth with `/auth/callback?next=/leagues/join/<CODE>`), returns to the same link, and joins with one tap.
- League ranking refreshes on the live match poll interval during live fixtures.
- UI follows the light theme tokens in agents.md section 9.

## Demo mode

- Create, join by code, trade, and view ranking for the single demo user; no simulated other members. Fallback storage mirrors existing in-memory/file repository patterns.

## Phases

Each phase ships and is verified on its own before the next starts. UX-3 (historical FT closing price) ships before L3.

- **L1 Wallet foundation.** The full migration above, creating all four tables (`wallets.league_id` references `leagues`, so they ship together and the Drizzle schema matches the database from L1 on), plus the wallet-scoped ledger. No league API or UI. Touches `ledgerRepository.ts` (Postgres and file implementations, including `adjustCash` / `resetUser`), `apiAuthService.ts`, `api/orders/route.ts`, `api/portfolio/route.ts`, `ensureUser`, store `portfolioSlice` / `authSlice`, and existing tests (`ledgerRepository`, `authAuthorization`, `authFlow`, and others that assume one balance per user). Done when existing trading, portfolio, and all tests behave exactly as before.
- **L2 Leagues.** League API and UI on the tables from L1: create / public list / invite link (including the logged-out return flow) / join / kick, limits, order-panel wallet selector, and active-wallet bar.
- **L3 Competition.** Live ranking, eligibility rule, cron and fallback finalization with prices as of `ends_at`, stored final results, result card, top-3 badges.

## Left to the builder

- Exact invite-code alphabet, route paths beyond those named, component breakdown.
- Whether live ranking is computed on read or cached per poll (measure first).
- Result card image rendering approach.
- Rate-limit values for league creation and join.
