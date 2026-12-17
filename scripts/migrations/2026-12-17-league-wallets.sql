-- League wallets, phase L1: wallet-scoped cash, holdings, and ledger.
-- Design: docs/superpowers/specs/2026-12-17-league-wallets-design.md
--
-- Run once against the Supabase database (DIRECT_URL, not the pooler) before
-- deploying code that reads `wallets`. Everything runs in one transaction: any
-- failed statement or check aborts the whole migration and leaves no partial state.
--
-- Object names match `src/db/schema.ts` exactly so `drizzle-kit push` reports no
-- changes afterwards. `users.cash_balance` stays in place (the app stops writing
-- it); dropping it is a separate change.

BEGIN;

-- 1. New tables, in foreign-key order: leagues -> wallets -> league_members -> user_badges.
CREATE TABLE IF NOT EXISTS "leagues" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "owner_id" text NOT NULL,
  "invite_code" text NOT NULL,
  "visibility" text NOT NULL,
  "competition_scope" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "starting_balance" bigint DEFAULT 100000 NOT NULL,
  "max_members" integer DEFAULT 50 NOT NULL,
  "starts_at" timestamp with time zone NOT NULL,
  "join_deadline" timestamp with time zone NOT NULL,
  "ends_at" timestamp with time zone NOT NULL,
  "finalized_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "leagues_invite_code_unique" UNIQUE ("invite_code"),
  CONSTRAINT "leagues_owner_id_users_id_fk" FOREIGN KEY ("owner_id")
    REFERENCES "public"."users" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION
);

CREATE TABLE IF NOT EXISTS "wallets" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "type" text NOT NULL,
  "league_id" text,
  "cash_balance" bigint DEFAULT 100000 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "wallets_user_id_users_id_fk" FOREIGN KEY ("user_id")
    REFERENCES "public"."users" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "wallets_league_id_leagues_id_fk" FOREIGN KEY ("league_id")
    REFERENCES "public"."leagues" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE TABLE IF NOT EXISTS "league_members" (
  "id" serial PRIMARY KEY NOT NULL,
  "league_id" text NOT NULL,
  "user_id" text NOT NULL,
  "wallet_id" text NOT NULL,
  "joined_at" timestamp with time zone DEFAULT now() NOT NULL,
  "kicked_at" timestamp with time zone,
  "first_fill_at" timestamp with time zone,
  "final_rank" integer,
  "final_total_value" bigint,
  "final_return_pct" double precision,
  CONSTRAINT "league_members_league_id_leagues_id_fk" FOREIGN KEY ("league_id")
    REFERENCES "public"."leagues" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "league_members_user_id_users_id_fk" FOREIGN KEY ("user_id")
    REFERENCES "public"."users" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "league_members_wallet_id_wallets_id_fk" FOREIGN KEY ("wallet_id")
    REFERENCES "public"."wallets" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE TABLE IF NOT EXISTS "user_badges" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "league_id" text NOT NULL,
  "rank" integer NOT NULL,
  "granted_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "user_badges_user_id_users_id_fk" FOREIGN KEY ("user_id")
    REFERENCES "public"."users" ("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "user_badges_league_id_leagues_id_fk" FOREIGN KEY ("league_id")
    REFERENCES "public"."leagues" ("id") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE UNIQUE INDEX IF NOT EXISTS "wallets_user_default_uidx"
  ON "wallets" USING btree ("user_id") WHERE "wallets"."type" = 'default';
CREATE UNIQUE INDEX IF NOT EXISTS "wallets_user_league_uidx"
  ON "wallets" USING btree ("user_id", "league_id");
CREATE INDEX IF NOT EXISTS "wallets_user_idx"
  ON "wallets" USING btree ("user_id");
CREATE UNIQUE INDEX IF NOT EXISTS "league_members_league_user_uidx"
  ON "league_members" USING btree ("league_id", "user_id");
CREATE INDEX IF NOT EXISTS "league_members_user_idx"
  ON "league_members" USING btree ("user_id");
CREATE INDEX IF NOT EXISTS "league_members_wallet_idx"
  ON "league_members" USING btree ("wallet_id");
CREATE UNIQUE INDEX IF NOT EXISTS "user_badges_user_league_uidx"
  ON "user_badges" USING btree ("user_id", "league_id");

-- RLS on with no policies (the app connects as the table owner, which bypasses
-- RLS), and every privilege of Supabase's API roles revoked, so the Data API
-- cannot reach balances or league data.
ALTER TABLE "leagues" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "wallets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "league_members" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_badges" ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format(
        'REVOKE ALL ON TABLE "leagues", "wallets", "league_members", "user_badges" FROM %I',
        api_role
      );
      EXECUTE format(
        'REVOKE ALL ON SEQUENCE "league_members_id_seq", "user_badges_id_seq" FROM %I',
        api_role
      );
    END IF;
  END LOOP;
END $$;

-- 2. Wallet reference on positions and ledger rows (filled in below, then NOT NULL).
ALTER TABLE "holdings" ADD COLUMN IF NOT EXISTS "wallet_id" text
  CONSTRAINT "holdings_wallet_id_wallets_id_fk"
  REFERENCES "public"."wallets" ("id") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "ledger_entries" ADD COLUMN IF NOT EXISTS "wallet_id" text
  CONSTRAINT "ledger_entries_wallet_id_wallets_id_fk"
  REFERENCES "public"."wallets" ("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- 3. One default wallet per existing user, carrying over the current balance.
INSERT INTO "wallets" ("id", "user_id", "type", "league_id", "cash_balance")
SELECT 'w-' || gen_random_uuid()::text, u."id", 'default', NULL, u."cash_balance"
FROM "users" u
ON CONFLICT DO NOTHING;

-- 4. Existing positions and ledger rows belong to the owner's default wallet.
UPDATE "holdings" h
SET "wallet_id" = w."id"
FROM "wallets" w
WHERE w."user_id" = h."user_id" AND w."type" = 'default' AND h."wallet_id" IS NULL;

UPDATE "ledger_entries" e
SET "wallet_id" = w."id"
FROM "wallets" w
WHERE w."user_id" = e."user_id" AND w."type" = 'default' AND e."wallet_id" IS NULL;

-- 5. Every row now has a wallet.
ALTER TABLE "holdings" ALTER COLUMN "wallet_id" SET NOT NULL;
ALTER TABLE "ledger_entries" ALTER COLUMN "wallet_id" SET NOT NULL;

-- 6. Position uniqueness moves from (user, player) to (wallet, player).
DROP INDEX IF EXISTS "holdings_user_player_uidx";
CREATE UNIQUE INDEX IF NOT EXISTS "holdings_wallet_player_uidx"
  ON "holdings" USING btree ("wallet_id", "player_id");
CREATE INDEX IF NOT EXISTS "holdings_wallet_idx"
  ON "holdings" USING btree ("wallet_id");
CREATE INDEX IF NOT EXISTS "ledger_entries_wallet_created_idx"
  ON "ledger_entries" USING btree ("wallet_id", "created_at");

-- 7. Abort unless every user has exactly one default wallet.
DO $$
DECLARE
  users_without_one_default integer;
BEGIN
  SELECT count(*) INTO users_without_one_default
  FROM "users" u
  WHERE (
    SELECT count(*) FROM "wallets" w
    WHERE w."user_id" = u."id" AND w."type" = 'default'
  ) <> 1;
  IF users_without_one_default > 0 THEN
    RAISE EXCEPTION 'league wallets migration: % users lack exactly one default wallet',
      users_without_one_default;
  END IF;
END $$;

COMMIT;
