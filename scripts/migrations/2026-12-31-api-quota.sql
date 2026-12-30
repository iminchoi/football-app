-- Calls left for the day at an external data provider, as reported with its last answer
-- (`api_provider_quotas`, one row per provider). Every server instance reads it, so that a
-- new one knows how many calls are left before its first own call.
--
-- Run against the Supabase database as `postgres` (DIRECT_URL, not the pooler). Code that
-- needs the table works without it, on the numbers each instance sees itself. Everything runs
-- in one transaction, and running it again is safe. Names match `src/db/schema.ts`.
--
-- The app connects as the table owner, which bypasses RLS. The Supabase Data API roles
-- (`anon`, `authenticated`) get no access: RLS is on without policies and every grant is
-- revoked.

BEGIN;

CREATE TABLE IF NOT EXISTS public.api_provider_quotas (
  provider text PRIMARY KEY NOT NULL,
  remaining integer NOT NULL,
  observed_at timestamp with time zone NOT NULL
);

ALTER TABLE public.api_provider_quotas ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE public.api_provider_quotas
FROM anon, authenticated, PUBLIC;

COMMIT;
