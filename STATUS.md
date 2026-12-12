## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, with `ledger_entries.idempotency_key` and `ledger_entries_user_idempotency_uidx` pushed live to Supabase), Supabase Auth SSR enforcement, P2 store domain slices, and unified light UI remain intact.
- Resolved all 3 follow-up Minor findings: clamped trusted server `detectedAt` to `nowMs` in `mergeLastMajorEventAt` to survive cross-instance NTP skew while still rejecting future client timestamps, guarded `portfolioSlice` SELL `realizedPnL` against double-counting on `idempotentReplay` or duplicate `entry.id`, and applied `ledger_entries.idempotency_key` + unique index to Supabase PostgreSQL via `drizzle-kit push`.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (119/119 across 19 files).

## Recent Changes
- `src/lib/orders/orderPriceVerifier.ts`, `tests/apiValidationAndPriceVerification.test.ts`: Clamped positive `serverTs` with `Math.min(serverTs, nowMs)` in `mergeLastMajorEventAt` and added 50ms cross-instance NTP skew circuit-breaker regression test.
- `src/store/slices/portfolioSlice.ts`, `tests/tradeStoreSlices.test.ts`: Added `idempotentReplay?: boolean` to `ServerOrderResponsePayload`, skipped `realizedPnL` accumulation when `idempotentReplay` is true or `entry.id` already exists in `transactions`, and added replay unit test.
- Supabase PostgreSQL (`npx drizzle-kit push --force`): Applied `ALTER TABLE ledger_entries ADD COLUMN idempotency_key text` and `CREATE UNIQUE INDEX ledger_entries_user_idempotency_uidx`.

## Known Issues & Next Steps
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
