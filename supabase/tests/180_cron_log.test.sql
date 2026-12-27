begin;
\ir _helpers.psql
select plan(9);

-- pg_cron writes one row per run into cron.job_run_details and never deletes any.
-- The real rows go (inside this transaction); the test rows get negative runids,
-- so a run that pg_cron logs while the test runs cannot change the outcome.
delete from cron.job_run_details;

insert into cron.job_run_details (runid, jobid, database, username, command, status, start_time, end_time) values
  (-10, 0, 'postgres', 'postgres', 'select 1', 'failed',    null, null),
  (-9,  0, 'postgres', 'postgres', 'select 1', 'succeeded', now() - interval '7 days 1 minute', now() - interval '7 days 1 minute'),
  (-8,  0, 'postgres', 'postgres', 'select 1', 'succeeded', now() - interval '6 days 23 hours 59 minutes', now() - interval '6 days 23 hours 59 minutes'),
  (-7,  0, 'postgres', 'postgres', 'select 1', 'running',   now() - interval '8 days', null),
  (-6,  0, 'postgres', 'postgres', 'select 1', 'running',   now() - interval '1 hour', null),
  (-5,  0, 'postgres', 'postgres', 'select 1', 'failed',    null, null);

select is(private.purge_cron_log(), 3, 'three runs are older than 7 days');
select is(
  (select array_agg(runid order by runid) from cron.job_run_details where runid < 0),
  array[-8, -6, -5]::bigint[],
  'kept: a run that ended inside 7 days, a run still going, and a run without times that is newer than the oldest kept one'
);
select is(private.purge_cron_log(), 0, 'a second pass finds nothing');

-- a run without any time (it never started) is only as old as its runid says:
-- without a dated run to compare with, it stays
delete from cron.job_run_details;
insert into cron.job_run_details (runid, jobid, database, username, command, status)
values (-4, 0, 'postgres', 'postgres', 'select 1', 'failed');
select is(private.purge_cron_log(), 0, 'no dated run to compare with: nothing is deleted');
select is((select count(*)::int from cron.job_run_details where runid = -4), 1, 'the undated run is still there');

-- cron job
select is((select schedule from cron.job where jobname = 'cbreak-cron-log'), '23 3 * * *', 'cron schedule: once a day');
select is((select command from cron.job where jobname = 'cbreak-cron-log'), 'select private.purge_cron_log()', 'cron command');

-- nobody but the database owner runs it
select ok(not has_function_privilege('authenticated', 'private.purge_cron_log()', 'execute'), 'authenticated cannot execute');
select ok(not has_function_privilege('anon', 'private.purge_cron_log()', 'execute'), 'anon cannot execute');

select * from finish();
rollback;
