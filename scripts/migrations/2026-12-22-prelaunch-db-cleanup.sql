-- Pre-launch cleanup: drop the unused `users.cash_balance` column and close the
-- Supabase Data API roles (`anon`, `authenticated`) out of every table and sequence.
--
-- Run against the Supabase database as `postgres` (DIRECT_URL, not the pooler).
-- Requires `scripts/migrations/2026-12-17-league-wallets.sql`. Everything runs in
-- one transaction, so a failed check or statement leaves no partial state, and
-- running it again is safe.
--
-- The app connects as the table owner, which bypasses RLS and needs none of the
-- revoked grants. `postgres` and `service_role` privileges and schema `USAGE` stay.
-- The dropped values cannot be restored; balances live in `wallets.cash_balance`.

BEGIN;

-- 1. Abort unless every user has exactly one default wallet.
DO $$
DECLARE
  users_without_one_default integer;
BEGIN
  SELECT count(*) INTO users_without_one_default
  FROM public.users u
  WHERE (
    SELECT count(*) FROM public.wallets w
    WHERE w.user_id = u.id AND w.type = 'default'
  ) <> 1;
  IF users_without_one_default > 0 THEN
    RAISE EXCEPTION 'prelaunch cleanup: % users lack exactly one default wallet',
      users_without_one_default;
  END IF;
END $$;

-- 2. Balances live in `wallets`.
ALTER TABLE public.users DROP COLUMN IF EXISTS cash_balance;

-- 3. RLS on with no policies, on every table in `src/db/schema.ts`.
ALTER TABLE public.fixtures_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.leagues ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.league_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_badges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.holdings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.squad_posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.squad_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.squad_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.player_listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.player_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_follows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

-- 4. No Data API access to existing tables and sequences.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM anon, authenticated, PUBLIC;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated, PUBLIC;

-- 5. Same for tables and sequences `postgres` creates later.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM anon, authenticated, PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM anon, authenticated, PUBLIC;

COMMIT;
