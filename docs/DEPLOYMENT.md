# Deployment Guide

PitchTrade runs on Vercel (Next.js) with Supabase (PostgreSQL and Auth).

## 1. Environment variables

Set these in the Vercel project. `.env.example` shows the expected formats. `NEXT_PUBLIC_*` values are inlined at build time, so redeploy after changing one.

### Required in production

| Key | Purpose | When unset |
| :-- | :-- | :-- |
| `DATABASE_URL` | Supabase transaction pooler URI (port 6543), used at runtime | Falls back to file/in-memory storage, which does not persist on Vercel |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL | Account APIs answer `503 AUTH_NOT_CONFIGURED` |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` or `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Supabase public API key (either name) | Same as above |
| `API_FOOTBALL_KEY` | API-Football v3 key for real fixtures, lineups, and events | Football-Data.org or demo fixtures are shown |
| `CRON_SECRET` | Bearer token for the `/api/cron/*` routes (random, 16+ characters) | `kickoff-notifications` answers 503 and `radar-refresh` 401 |

### Optional

| Key | Purpose | When unset |
| :-- | :-- | :-- |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Browser push; all three are needed. Create the key pair with `npx web-push generate-vapid-keys`; the subject is a `mailto:` or `https://` URL | Reminders appear only in the in-app notification center |
| `FOOTBALL_DATA_API_KEY` | Football-Data.org fallback provider | Demo fixtures are the only fallback |
| `ENABLE_SIMULATED_EVENTS`, `SIMULATION_SECRET_SEED`, `MATCH_PROVIDER` | Simulation and replay providers for development | Leave unset in production |

`DIRECT_URL` (Supabase direct/session URI, port 5432) is only for migrations, `drizzle-kit`, `scripts/seedPlayerListings.ts`, and `scripts/refreshRadarStats.ts`. Keep it on the machine that runs them, not in Vercel.

`VERCEL_ENV` is a [Vercel system variable](https://vercel.com/docs/environment-variables/system-environment-variables). Keep **Enable access to System Environment Variables** checked: the `503 AUTH_NOT_CONFIGURED` guard depends on `VERCEL_ENV=production`, and without it an unconfigured deployment would trust client-supplied user ids.

## 2. Supabase

### Dashboard settings

- **Google sign-in** ([guide](https://supabase.com/docs/guides/auth/social-login/auth-google)): create a **Web application** OAuth client in Google Cloud, add the callback URL shown on the Supabase Google provider page to its authorized redirect URIs, then enter the client ID and secret on that provider page.
- **URL configuration** ([guide](https://supabase.com/docs/guides/auth/redirect-urls)): set the Site URL to the production origin and add these redirect URLs:
  - `https://<DOMAIN>/auth/callback`
  - `https://<DOMAIN>/auth/callback**` (the app appends `?next=<path>`; `**` matches any characters)
  - `https://<DOMAIN>/auth/reset-password`
- **Enable Manual Linking** ([guide](https://supabase.com/docs/guides/auth/auth-identity-linking)): turn it on in the authentication settings. The account panel needs it to link and unlink Google.

### Database

Run the files in `scripts/migrations/` in date order against `DIRECT_URL`, as `postgres`, before deploying code that depends on them. `npx drizzle-kit push` must then report `No changes detected`. In `league_radar_runs`, `last_refreshed_at` is null for a league without a completed refresh, and `last_attempted_at` stays although the app does not use it. Never confirm a push that drops a column.

In a new database, and after `2026-12-29-fixture-pricing.sql`, load all eight leagues once. This fills `season_fixture_lineups.record_json`, from which the pricing rates are computed. The hourly cron refreshes only one due league per run, so without this the last league has neutral rates for the first 8 hours or longer:

```bash
node --experimental-strip-types scripts/refreshRadarStats.ts --all
```

Check RLS and privileges in the SQL editor:

```sql
-- Expect one row per `pgTable` in src/db/schema.ts, all with rowsecurity = true.
SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;

-- Expect 0 rows from each.
SELECT grantee, table_name, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated');

SELECT grantee, object_name, privilege_type
FROM information_schema.role_usage_grants
WHERE object_schema = 'public' AND object_type = 'SEQUENCE'
  AND grantee IN ('anon', 'authenticated');
```

Create new tables as `postgres` (migrations or `drizzle-kit`). Default privileges are revoked only for that role; tables created by `supabase_admin` still grant access to `anon` and `authenticated`.

### Before deploying new price rules

A league must not start under one set of price rules and end under another. The first deployment of live pricing v3 (`src/lib/matchMarket.ts`) and every later change of the rules needs 0 rows from:

```sql
SELECT id, name, starts_at, ends_at FROM leagues
WHERE starts_at <= now() AND ends_at > now();
```

A league that has ended without `finalized_at` is ranked by the first cron run after the deployment, with the new rules. It stays open, with a `[leagues] … is not finalized yet` warning in the log, while a match that prices a held player has no settled result. With `API_FOOTBALL_KEY`, each cron run asks for such a match once (5 matches at most, and none while fewer than 1,000 daily calls are known to remain) and ranks the league again when the answer has a settled result; otherwise the next run tries again.

## 3. Function region and scheduled jobs

`vercel.json` runs the functions in `icn1` (Seoul), the region of the production database (`ap-northeast-2`): one request makes several queries in turn, and each one pays the distance. Move both together. The Hobby plan allows [one region](https://vercel.com/docs/functions/configuring-functions/region). The second part of the `x-vercel-id` response header names the region that answered.

Supabase Cron calls the two routes; [`scripts/supabaseCron.sql`](../scripts/supabaseCron.sql) creates the jobs. Run its blocks in order in the SQL editor of the production project, and edit the host in it when the domain changes. `vercel.json` sets no cron jobs: on the Hobby plan, cron jobs are limited to once per day, and a more frequent expression [fails the deployment](https://vercel.com/docs/cron-jobs/usage-and-pricing).

| Route | Schedule | Work |
| :-- | :-- | :-- |
| `/api/cron/kickoff-notifications` | every 5 minutes | Sends kickoff reminders, finalizes ended leagues, and stores the pricing rates of league fixtures before kickoff (only with `API_FOOTBALL_KEY`); up to 120 seconds |
| `/api/cron/radar-refresh` | every hour, minute 2 | Refreshes the season statistics of one due league, most overdue first ([rules](RADAR_PERCENTILE_RULES.md)); up to 300 seconds |

- `CRON_SECRET` is stored twice: in Vercel, and in Supabase Vault as `pitchtrade_cron_secret`. Change both together, or every call answers 401.
- Judge a run by `net._http_response` (kept for 6 hours), not by `cron.job_run_details`: the latter reports success as soon as the request is queued.
- A fixture whose rates are not stored before kickoff keeps neutral rates for good, so an outage around kickoff cannot be repaired later.

## 4. Smoke checklist after deploying

```bash
curl -sI https://<DOMAIN>/
curl -sI https://<DOMAIN>/sw.js
curl -si https://<DOMAIN>/api/auth/me
curl -si https://<DOMAIN>/api/cron/kickoff-notifications
curl -si https://<DOMAIN>/api/cron/radar-refresh
```

- [ ] `/` answers 200 with `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`, and `Permissions-Policy: camera=(), microphone=(), geolocation=()`.
- [ ] `/sw.js` answers 200 with `Cache-Control: no-cache, no-store, must-revalidate`.
- [ ] `/api/auth/me` answers 200 with `Cache-Control: no-store` and `"authEnabled":true`. `false` means the Supabase variables are missing from the build.
- [ ] `/api/cron/kickoff-notifications` without a token answers 401. 503 means `CRON_SECRET` is missing.
- [ ] `/api/cron/radar-refresh` without a token answers 401.
- [ ] `net._http_response` shows `status_code` 200 for both jobs (`scripts/supabaseCron.sql`, block 3).
- [ ] Google sign-in, sign-out, and the password reset email link return to the production domain.
