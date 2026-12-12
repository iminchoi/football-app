## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, with `ledger_entries.idempotency_key` unique index per user), Supabase Auth SSR enforcement, P2 store domain slices, and unified light UI remain intact.
- Resolved all 8 `POST /api/orders` & `apiSchemas.ts` audit findings (3 Critical, 3 Major, 2 Minor): blocked future client `lastMajorEventAt > nowMs` circuit-breaker bypass, removed untrusted `req.playerName` roster fallback matching, implemented end-to-end order `idempotencyKey` validation/deduplication (`400` missing, `200` replay, `409` payload mismatch) across schema, client, service, file/PG repositories, enforced pre-transaction `validateTradeOrder` (FT/30s/±15%) before DB locks, exported `createOrderSchema`, normalized offline fallback `fieldErrors`, and preserved `matchContext.matchId` type/length errors.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (119/119 across 19 files).

## Recent Changes
- `src/lib/orders/orderPriceVerifier.ts`: Clamped `mergeLastMajorEventAt` against `nowMs` (rejecting future client timestamps) and removed untrusted `req.playerName` fallback matching in `findPlayerInMatchRoster` and `deriveEventsFromServerMatch`.
- `src/lib/validation/apiSchemas.ts`: Added required `idempotencyKey` validation to `parseOrdersPostBody`, exported `createOrderSchema` / `CreateOrderInput`, and guarded `matchContext.matchId` missing error against overwriting type/length errors.
- `src/db/schema.ts`, `src/lib/repositories/ledgerRepository.ts`, `src/lib/auth/apiAuthService.ts`, `src/store/slices/portfolioSlice.ts`: Added `(user_id, idempotency_key)` unique index, atomic idempotency replay/conflict handling in both `PostgresLedgerRepository` and `FileLedgerRepository`, pre-transaction `validateTradeOrder` gate before `executeOrder`, unified offline `fieldErrors`, and client UUID `idempotencyKey` generation.
- `tests/{apiValidationAndPriceVerification,ledgerRepository,authAuthorization,tradeStoreSlices}.test.ts`: Added regression and checklist tests for `createOrderSchema`, `idempotencyKey` (`400`/replay/`409`), future `lastMajorEventAt`, `playerName` spoofing, pre-tx FT/±15% gate, offline `fieldErrors`, and PG `INSUFFICIENT_HOLDINGS` / idempotency rollback.

## Known Issues & Next Steps
- Push `ledger_entries.idempotency_key` column & unique index to production Supabase DB (`drizzle-kit push` or SQL migration) before deploying idempotent order writes to Postgres.
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
