-- pg_cron logs every run in cron.job_run_details and never deletes a row. The two
-- per-minute jobs (coffeebreak-purge, cbreak-stats) add 2,880 rows a day, so after
-- six weeks the table held about 127,000. Keep 7 days, purged once a day.

create function private.purge_cron_log() returns int
language plpgsql security definer set search_path = '' as $$
declare
  cutoff timestamptz := now() - interval '7 days';
  keep bigint;
  n int;
begin
  -- A run that never started (e.g. "connection failed") has neither time. Runids
  -- rise with time, so such a run is old when it is below the oldest dated run
  -- that stays; without one to compare with, it stays.
  select min(runid) into keep
  from cron.job_run_details
  where coalesce(end_time, start_time) >= cutoff;

  delete from cron.job_run_details
  where coalesce(end_time, start_time) < cutoff
     or (end_time is null and start_time is null and runid < keep);
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function private.purge_cron_log() from public, anon, authenticated;

do $$ begin
  if exists (select 1 from cron.job where jobname = 'cbreak-cron-log') then
    perform cron.unschedule('cbreak-cron-log');
  end if;
  perform cron.schedule('cbreak-cron-log', '23 3 * * *', 'select private.purge_cron_log()');
end $$;
