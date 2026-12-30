-- Records of finished league fixtures: `season_fixture_lineups.record_json`
-- (rules: docs/RADAR_PERCENTILE_RULES.md, section 7).
--
-- Run against the Supabase database as `postgres` (DIRECT_URL, not the pooler), before code
-- that reads the column. Everything runs in one transaction, and running it again is safe.
-- Names match `src/db/schema.ts`, so `npx drizzle-kit push` reports no changes afterwards.

BEGIN;

ALTER TABLE public.season_fixture_lineups
  ADD COLUMN IF NOT EXISTS record_json jsonb;

COMMIT;
