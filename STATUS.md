## Current State
- PitchTrade engine v2.5 frozen (`v2.5-engine-freeze`); Supabase PostgreSQL + Drizzle ORM (7 tables, `ledger_entries.idempotency_key` + unique index live), Supabase Auth SSR enforcement, P2 store domain slices, and unified light UI remain intact.
- Resolved Formation Pitch vs Right Order Dock layout imbalance and unified all 11 pitch player card dimensions (`0px` width/height variance across `1024x768`, `390x844`, `375x812`, `1440x820`, `1920x1000`) via CSS container query units (`cqi`).
- `npx tsc --noEmit --incremental false` passes (0 errors); `node --experimental-strip-types --test tests/*.test.ts` passes (119/119 across 19 files).

## Recent Changes
- `src/components/matches/FormationPitchModal.tsx`: Replaced per-row `flex-1` stretching on `PitchPlayerNode` with container-query uniform sizing (`[container-type:inline-size]` + `--pitch-cols` + `cqi` width formula) and locked single-line top heatmap & meta rows so all 11 formation cards share identical width and height on every viewport (`111x112` at `1024px`, `74x101` at `390px`, `70x101` at `375px`, `158x100` at `1440px`).

## Known Issues & Next Steps
- Next UI polish items awaiting user go-ahead: team color master & clash-avoiding away kit rule, position label standardization + line color badges + PRE visual hierarchy, and clickable player header in trade panels opening `PlayerDetailModal`.
- Authenticated browser E2E order execution (`200` + DB ledger write) requires signing in with a real Supabase account in the browser session.

## Known Engine Limitations
- Position-level expected rate `E` (not per-player shrinkage yet); `RATES` tolerance band is roughly `-17% ~ +32%` for `<= 1.0%p` max position spread.
- Roughly 50% (`48.5%~50.0%`) of `+15%` upper-limit hits occur within 2 or fewer individual events.
