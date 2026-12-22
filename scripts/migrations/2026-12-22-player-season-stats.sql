-- Season statistics and radar percentiles: `player_season_stats`, `league_radar_runs`,
-- and `season_fixture_lineups` (rules: docs/RADAR_PERCENTILE_RULES.md).
--
-- Run against the Supabase database as `postgres` (DIRECT_URL, not the pooler).
-- Everything runs in one transaction, and running it again is safe. Names match
-- `src/db/schema.ts`, so `npx drizzle-kit push` reports no changes afterwards.
--
-- The app connects as the table owner, which bypasses RLS. The Supabase Data API
-- roles (`anon`, `authenticated`) get no access: RLS is on without policies and
-- every grant is revoked.

BEGIN;

CREATE TABLE IF NOT EXISTS public.player_season_stats (
  player_id text NOT NULL,
  api_league_id integer NOT NULL,
  season integer NOT NULL,
  external_player_id integer NOT NULL,
  canonical_league_id text NOT NULL,
  league_name text NOT NULL,
  season_label text NOT NULL,
  player_name text NOT NULL,
  team_name text NOT NULL,
  api_position text,
  detailed_position text,
  profile_key text,
  appearances integer NOT NULL,
  minutes integer NOT NULL,
  goals integer NOT NULL,
  assists integer NOT NULL,
  rating double precision,
  radar_status text NOT NULL,
  pool_label text,
  pool_size integer,
  raw_stats_json jsonb NOT NULL,
  radar_axes_json jsonb,
  computed_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT player_season_stats_pkey PRIMARY KEY (player_id, api_league_id, season)
);

CREATE INDEX IF NOT EXISTS player_season_stats_player_idx
  ON public.player_season_stats USING btree (player_id);
CREATE INDEX IF NOT EXISTS player_season_stats_league_season_idx
  ON public.player_season_stats USING btree (api_league_id, season);

CREATE TABLE IF NOT EXISTS public.league_radar_runs (
  api_league_id integer PRIMARY KEY NOT NULL,
  canonical_league_id text NOT NULL,
  league_name text NOT NULL,
  season integer NOT NULL,
  season_label text NOT NULL,
  player_count integer NOT NULL,
  qualified_count integer NOT NULL,
  pages_fetched integer NOT NULL,
  lineup_fixtures_count integer NOT NULL,
  last_refreshed_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS public.season_fixture_lineups (
  fixture_id integer PRIMARY KEY NOT NULL,
  api_league_id integer NOT NULL,
  season integer NOT NULL,
  starts_json jsonb NOT NULL,
  fetched_at timestamp with time zone NOT NULL
);

CREATE INDEX IF NOT EXISTS season_fixture_lineups_league_season_idx
  ON public.season_fixture_lineups USING btree (api_league_id, season);

ALTER TABLE public.player_season_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.league_radar_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.season_fixture_lineups ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE
  public.player_season_stats,
  public.league_radar_runs,
  public.season_fixture_lineups
FROM anon, authenticated, PUBLIC;

COMMIT;
