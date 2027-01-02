-- Supabase Cron jobs that call the two /api/cron routes of the production deployment.
-- Run the blocks one at a time, in order, in the SQL editor of the PitchTrade project.
-- Block 2 can be run again: a job with the same name is replaced.

-- Block 1: run once. Replace <CRON_SECRET> with the value set in Vercel, and do not save it here.
-- To change it later:
--   select vault.update_secret(
--     (select id from vault.secrets where name = 'pitchtrade_cron_secret'), '<CRON_SECRET>');
select vault.create_secret('<CRON_SECRET>', 'pitchtrade_cron_secret');

-- Block 2: extensions and jobs.
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

do $check$
begin
  if coalesce(
    (select decrypted_secret from vault.decrypted_secrets where name = 'pitchtrade_cron_secret'),
    '<CRON_SECRET>'
  ) = '<CRON_SECRET>' then
    raise exception 'pitchtrade_cron_secret is missing or still the placeholder: see block 1';
  end if;
end
$check$;

-- The timeouts are the `maxDuration` of the routes; the default of pg_net is a few seconds.
select cron.schedule(
  'pitchtrade-kickoff-notifications',
  '*/5 * * * *',
  $job$
  select net.http_get(
    url := 'https://pitchtrade.vercel.app/api/cron/kickoff-notifications',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (
      select decrypted_secret from vault.decrypted_secrets where name = 'pitchtrade_cron_secret'
    )),
    timeout_milliseconds := 120000
  );
  $job$
);

-- Minute 2 keeps this long request from starting together with the job above.
select cron.schedule(
  'pitchtrade-radar-refresh',
  '2 * * * *',
  $job$
  select net.http_get(
    url := 'https://pitchtrade.vercel.app/api/cron/radar-refresh',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (
      select decrypted_secret from vault.decrypted_secrets where name = 'pitchtrade_cron_secret'
    )),
    timeout_milliseconds := 300000
  );
  $job$
);

-- Block 3: check after the next multiple of five minutes. Expect status_code 200.
-- cron.job_run_details only shows that a request was queued, not what the route answered.
-- Responses are kept for 6 hours.
select created, status_code, timed_out, error_msg, left(content, 500) as content
from net._http_response
order by created desc
limit 10;

-- Block 4: leagues that have ended but are not ranked yet. Expect 0 rows after a few runs.
select id, name, ends_at from leagues where ends_at <= now() and finalized_at is null;

-- To stop the jobs:
--   select cron.unschedule('pitchtrade-kickoff-notifications');
--   select cron.unschedule('pitchtrade-radar-refresh');
