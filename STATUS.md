## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables) and Supabase Auth SSR session enforcement remain intact.
- Resolved all 9 P1 QA findings (2 Critical, 4 Major, 3 Minor): stripped client `nowMs` from HTTP schemas, enforced player-match ownership & authoritative Branch B pricing, supported deterministic `pitch-*` and multi-match dual-eligibility players, stamped persistent `detectedAt` in `ApiFootballProvider`, enforced 401 auth before query/JSON parsing, shared memory `FixtureCacheRepository` via `globalThis` + `listRecentCachedMatches`, synced client quote on `409 PRICE_MISMATCH`, and unified `clampMatchEventMinute(1..95)`.
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (108/108).

## Recent Changes
- `src/lib/validation/apiSchemas.ts`, `src/lib/auth/apiAuthService.ts`, `src/app/api/{orders,portfolio,squad-feed}/**`: Removed `nowMs` from HTTP body schemas (kept as internal test-only handler parameter) and moved `401 AUTH_REQUIRED` checks ahead of GET query validation and POST `request.json()`/`!isObject` parsing.
- `src/lib/orders/orderPriceVerifier.ts`, `src/lib/providers/ApiFootballProvider.ts`, `src/lib/repositories/fixtureCacheRepository.ts`, `src/lib/priceEngine.ts`, `src/store/useTradeStore.ts`: Verified player belongs to `matchContext.matchId`, enforced server authoritative price + 2% slippage on simulated matches, added `buildTeamLineupForMatch` (`pitch-*`) & static dual-match seed event parity, stamped persistent `detectedAt` on live `GOAL`/`RED_CARD`/`PENALTY` events, bound fallback memory cache to `globalThis` with recent-match scan, synced client `currentPrice` on `409 PRICE_MISMATCH`, and unified `clampMatchEventMinute`.
- `tests/apiValidationAndPriceVerification.test.ts`, `tests/authAuthorization.test.ts`: Added regression coverage for all 9 QA scenarios including `ApiFootballProvider -> FixtureCacheRepository -> OrderPriceVerifier` circuit breaker integration.

## Known Issues & Next Steps
- Verify unified light UI and live order submission flows in a browser session.
- Split `src/store/useTradeStore.ts` (~4,100 lines) into domain slices (auth, market, portfolio, squad).

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
