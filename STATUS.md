## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables) and Supabase Auth SSR session enforcement remain intact.
- Implemented P1 server-side authoritative order price/status verification (`POST /api/orders`) and zero-dependency runtime input schema validation across all API routes (`orders`, `portfolio`, `squad-feed`, `squad-feed/[postId]`, `comments`, `matches`).
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (107/107).

## Recent Changes
- `src/lib/validation/apiSchemas.ts`: Added strict runtime schema validators for query params, path IDs, and JSON bodies across all API routes (returning `400 INVALID_INPUT` + `fieldErrors` while preserving `401`/`403` auth precedence).
- `src/lib/orders/orderPriceVerifier.ts`: Added server-side authoritative quote/status verifier backed by `FixtureCacheRepository` and static match/player catalogs (blocks tampered prices with `409 PRICE_MISMATCH`, blocks FT spoofing and recent-goal circuit breakers with `422 ORDER_GATE_REJECTED`, rejects unknown players with `422 PLAYER_NOT_FOUND`).
- `src/lib/auth/apiAuthService.ts`, `src/app/api/{orders,portfolio,matches,squad-feed}/**`, `src/types/index.ts`, `tests/apiValidationAndPriceVerification.test.ts`: Wired schema validation and production order price verification across all routes and added unit tests.

## Known Issues & Next Steps
- Verify unified light UI and real order submission flows in a live browser session.
- Split `src/store/useTradeStore.ts` (~4,100 lines) into domain slices (auth, market, portfolio, squad).

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
