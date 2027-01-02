-- Records of finished league fixtures (`season_fixture_lineups.record_json`, rules:
-- docs/RADAR_PERCENTILE_RULES.md, section 7) and pricing inputs per fixture
-- (`fixture_pricing_inputs`).
--
-- Run against the Supabase database as `postgres` (DIRECT_URL, not the pooler), before code
-- that reads them. Everything runs in one transaction, and running it again is safe.
-- Names match `src/db/schema.ts`, so `npx drizzle-kit push` reports no changes afterwards.
--
-- The app connects as the table owner, which bypasses RLS. The Supabase Data API roles
-- (`anon`, `authenticated`) get no access: RLS is on without policies and every grant is
-- revoked.

BEGIN;

ALTER TABLE public.season_fixture_lineups
  ADD COLUMN IF NOT EXISTS record_json jsonb;

CREATE TABLE IF NOT EXISTS public.fixture_pricing_inputs (
  fixture_id integer NOT NULL,
  pricing_version text NOT NULL,
  api_league_id integer NOT NULL,
  season integer NOT NULL,
  home_matches integer NOT NULL,
  away_matches integer NOT NULL,
  rates_json jsonb NOT NULL,
  computed_at timestamp with time zone NOT NULL,
  CONSTRAINT fixture_pricing_inputs_pkey PRIMARY KEY (fixture_id, pricing_version)
);

ALTER TABLE public.fixture_pricing_inputs ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE public.fixture_pricing_inputs
FROM anon, authenticated, PUBLIC;

COMMIT;
