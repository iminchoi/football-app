-- Brings `league_radar_runs` to the columns of `src/db/schema.ts`: a nullable
-- `last_attempted_at`, and a `last_refreshed_at` that may be null for a league without a
-- completed refresh.
--
-- Run against the Supabase database as `postgres` (DIRECT_URL, not the pooler). A database
-- that already has both stays as it is, and running it again is safe. No data is changed.

BEGIN;

ALTER TABLE public.league_radar_runs
  ADD COLUMN IF NOT EXISTS last_attempted_at timestamp with time zone;

ALTER TABLE public.league_radar_runs
  ALTER COLUMN last_refreshed_at DROP NOT NULL;

COMMIT;
