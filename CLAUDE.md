# CLAUDE.md

PitchTrade: a virtual football-player stock trading app (Next.js App Router, TypeScript, Tailwind v3.4, Zustand, Supabase + Drizzle). Prices move with live match events; trading uses closed, non-cashable points (PT).

@agents.md

At the start of a session, also read `STATUS.md` (current state and next steps) and `docs/MISTAKES.md` (recurring bugs and the patterns that prevent them).

## Commands

```bash
npm run dev                                              # dev server on :3000
npx tsc --noEmit --incremental false                     # type check
node --experimental-strip-types --test tests/*.test.ts   # all tests (node:test)
node --experimental-strip-types scripts/simulateBalance.ts --matches=2000 --seeds=5   # v3 pricing fairness report (about 30 s)
npm run db:generate && npm run db:push                   # Drizzle migrations (uses DIRECT_URL)
```

- Do not run `npm run build` while a dev server is running; both write `.next/`.
- Demo mode: start the dev server with `API_FOOTBALL_KEY` and `FOOTBALL_DATA_API_KEY` empty (e.g. `env API_FOOTBALL_KEY= FOOTBALL_DATA_API_KEY= npm run dev`) to get the curated fixtures in `src/data/dummyData.ts`, which include LIVE, PRE (`UPCOMING`), and FT matches with full lineups. Without `DATABASE_URL` / Supabase keys the app falls back to in-memory/file storage and local demo auth.

## Frozen economy engine (v2.5)

Do not change `src/lib/weights.ts`, the v2.5 constants in `src/lib/priceEngine.ts`, `src/lib/orderGate.ts`, `src/lib/marketTick.ts`, or `src/lib/providers/SimulatedEventsProvider.ts` unless the task explicitly asks for an engine change. Price math for UI and order execution goes through `resolvePlayerQuote` (`src/lib/playerQuote.ts`); never recompute it in components.

## Code layout notes

- `src/lib/` holds shared logic used by both API routes and node tests. Import within `src/lib` with relative paths and explicit `.ts` extensions (e.g. `"../types/index.ts"`); node tests cannot resolve the `@/` alias.
- Tailwind scans `src/lib/**` too, because helpers such as `positionLabel.ts` return class strings.
- Store: `src/store/useTradeStore.ts` composes domain slices in `src/store/slices/`.
- Order and auth flow: `src/app/api/*/route.ts` stay thin and delegate to `src/lib/auth/apiAuthService.ts`, `src/lib/orders/orderPriceVerifier.ts`, and `src/lib/repositories/*`. Input schemas live in `src/lib/validation/apiSchemas.ts`.
- Team colors: `src/lib/teamColors.ts`. Position labels: `src/lib/positionLabel.ts`. Player display names: `src/lib/playerDisplayName.ts`.

## UI verification

For UI changes, check 375x812 and 1440x900 in the browser (demo mode covers PRE and LIVE states) and confirm zero console errors after a full reload; errors logged during hot reloads mid-edit are not meaningful.
