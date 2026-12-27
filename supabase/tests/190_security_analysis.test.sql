begin;
\ir _helpers.psql
select plan(54);

select tests.create_user('sa_mod', 'moderator') as modx \gset
select tests.create_user('sa_adm', 'admin') as adm \gset
select tests.create_user('sa_user') as usr \gset
select tests.create_user('sa_rep') as rep \gset
select tests.create_user('sa_flap') as flap \gset

-- 1. the hash of a GitHub id is not written into the moderation log --------------------------------
insert into public.banned_github_ids (github_id_hash, banned_at) values (private.github_hash(880100), now());
select tests.login_as(:'adm');
select lives_ok($$select public.admin_unban_github_id(880100, 'appeal ok')$$, 'an admin lifts the ban of a deleted account');
select tests.logout();
select is((select details from public.mod_actions where action = 'admin_unban_github_id'), '{}'::jsonb,
  'the audit row holds no hash');
select is((select reason from public.mod_actions where action = 'admin_unban_github_id'), 'appeal ok', 'the reason is logged');
select is((select count(*)::int from public.banned_github_ids where github_id_hash = private.github_hash(880100)), 0,
  'the ban is gone');

-- 2. open reports expire ------------------------------------------------------------------------------
insert into public.reports (reporter_id, target_id, reason, snapshot) values
  (:'rep', :'usr', 'open89', '{}'),
  (:'rep', :'usr', 'open91', '{}');
update public.reports set created_at = now() - interval '89 days' where reason = 'open89';
update public.reports set created_at = now() - interval '91 days' where reason = 'open91';
select is((private.purge_expired())->'reports', '1'::jsonb, 'the purge counts an open report older than 90 days');
select is((select array_agg(reason order by reason) from public.reports where reason like 'open%'), array['open89'],
  'a younger open report stays');

-- 3. at most 20 session rows per account ------------------------------------------------------------
select tests.login_as(:'usr');
select public.join_room('lobby', '00000000-0000-4000-8000-000000000001');
select count(public.heartbeat(('00000000-0000-4000-8000-0000000000' || lpad(g::text, 2, '0'))::uuid))
from generate_series(2, 20) g;
select tests.logout();
select is((select count(*)::int from public.occupancy_sessions where user_id = :'usr'), 20, '20 sessions have a row each');
select tests.login_as(:'usr');
select lives_ok($$select public.heartbeat('00000000-0000-4000-8000-000000000021')$$, 'a 21st session still gets its heartbeat answered');
select lives_ok($$select public.join_room('lobby', '00000000-0000-4000-8000-000000000022')$$, 'and a 22nd may join');
select tests.logout();
select is((select count(*)::int from public.occupancy_sessions where user_id = :'usr'), 20, 'but neither gets a row');
update public.occupancy_sessions set last_seen = now() - interval '60 seconds'
where user_id = :'usr' and session_id = '00000000-0000-4000-8000-000000000001';
select tests.login_as(:'usr');
select public.heartbeat('00000000-0000-4000-8000-000000000001');
select tests.logout();
select is((select last_seen from public.occupancy_sessions
           where user_id = :'usr' and session_id = '00000000-0000-4000-8000-000000000001'), now(),
  'a session that has a row is still refreshed');
select tests.login_as(:'usr');
select public.leave_room('00000000-0000-4000-8000-000000000021');
select tests.logout();
select is((select count(*)::int from public.occupancy where user_id = :'usr'), 1,
  'a session without a row leaving does not end the others');
select tests.login_as(:'usr');
select public.leave_room();
select tests.logout();
select is((select count(*)::int from public.occupancy_sessions where user_id = :'usr'), 0, 'leaving for good removes every session');

-- 4. at most 6 entries into a room per person and minute -------------------------------------------
delete from realtime.messages;
select tests.login_as(:'flap');
select public.join_room('lobby'); select public.leave_room();
select public.join_room('lobby'); select public.leave_room();
select public.join_room('lobby'); select public.leave_room();
select public.join_room('lobby'); select public.leave_room();
select public.join_room('lobby'); select public.leave_room();
select public.join_room('lobby');
select tests.logout();
select is((select count(*)::int from realtime.messages where event = 'presence'), 11, 'six entries and five leaves are all announced');
select tests.login_as(:'flap');
select lives_ok($$select count(public.join_room('lobby')) from generate_series(1, 10)$$,
  'a live member joining again is not an entry');
select public.leave_room();
select throws_ok($$select public.join_room('lobby')$$, 'P0001', 'rate_limited', 'a seventh entry within the minute is refused');
select tests.logout();
select is((select count(*)::int from realtime.messages where event = 'presence'), 12, 'nothing happened silently: the leave was announced, the refused join was not');
select is((select count(*)::int from public.occupancy where user_id = :'flap'), 0, 'the refused person is not in the room');
select tests.login_as(:'rep');
select public.join_room('lobby');
select tests.logout();
select is((select count(*)::int from realtime.messages where event = 'presence'), 13, 'another person enters as before');
update private.rate_limits set window_start = now() - interval '61 seconds' where user_id = :'flap' and kind = 'enter';
select tests.login_as(:'flap');
select lives_ok($$select public.join_room('lobby')$$, 'a minute later the person may enter again');
select tests.logout();
select is((select payload->>'nickname' from realtime.messages where event = 'presence' order by inserted_at desc, id desc limit 1),
  'sa_flap', 'and is announced');
-- a row gone stale counts as an entry too (it may be announced: the instance can differ)
update public.occupancy set last_seen = now() - interval '100 seconds' where user_id = :'flap';
update private.rate_limits set count = 6 where user_id = :'flap' and kind = 'enter';
select tests.login_as(:'flap');
select throws_ok($$select public.join_room('lobby')$$, 'P0001', 'rate_limited', 'coming back on a stale row is an entry');
select tests.logout();

-- 5. an account that deleted itself can still be banned, for 30 days --------------------------------
select tests.create_auth_user(880001) as ghost \gset
select tests.login_as(:'ghost');
select public.claim_nickname('sa_ghost');
select tests.logout();
insert into public.reports (reporter_id, target_id, reason, snapshot)
values (:'rep', :'ghost', 'about the ghost', '{}') returning id as ghost_report \gset
insert into public.reports (reporter_id, target_id, reason, snapshot)
values (:'rep', :'usr', 'about a live user', '{}') returning id as live_report \gset
select tests.login_as(:'ghost');
select public.delete_my_account();
select tests.logout();
select is((select target_id from public.reports where id = :ghost_report), null, 'the report loses its target with the account');
select is((select report_ids from private.account_memory where github_id_hash = private.github_hash(880001)),
  array[:ghost_report]::bigint[], 'the memory keeps the reports about the account');
select is((select old_id from private.account_memory where github_id_hash = private.github_hash(880001)), :'ghost'::uuid,
  'and the account id the moderation log knows');
select is((select role::text from private.account_memory where github_id_hash = private.github_hash(880001)), 'user', 'and its role');

select tests.login_as(:'usr');
select throws_ok(format($$select public.mod_ban_deleted(%s, 'x')$$, :ghost_report), 'P0001', 'forbidden', 'a user cannot ban a deleted account');
select tests.logout();
select tests.login_as(:'modx');
select throws_ok($$select public.mod_ban_deleted(-1, 'x')$$, 'P0001', 'not_found', 'an unknown report is not_found');
select throws_ok(format($$select public.mod_ban_deleted(%s, 'x')$$, :live_report), 'P0001', 'not_found',
  'a report about a live account is not_found (mod_ban is for that)');
select throws_ok(format($$select public.mod_ban_deleted(%s, %L)$$, :ghost_report, repeat('x', 2001)), 'P0001', 'too_long',
  'the reason is limited as for mod_ban');
select lives_ok(format($$select public.mod_ban_deleted(%s, 'spam, then gone')$$, :ghost_report), 'a moderator bans the deleted account');
select tests.logout();
select is((select reason from public.banned_github_ids where github_id_hash = private.github_hash(880001)), 'spam, then gone',
  'the GitHub id is banned, with the reason');
select is((select count(*)::int from public.mod_actions where action = 'mod_ban_deleted'), 1, 'one audit row');
select tests.login_as(:'modx');
select lives_ok(format($$select public.mod_ban_deleted(%s, 'spam again')$$, :ghost_report), 'banning it again works, as mod_ban does');
select tests.logout();
select is((select reason from public.banned_github_ids where github_id_hash = private.github_hash(880001)), 'spam again',
  'and renews the reason');
delete from public.mod_actions where action = 'mod_ban_deleted' and reason = 'spam again';
select is((select target_id from public.mod_actions where action = 'mod_ban_deleted'), :'ghost'::uuid, 'about the old account id');
select is((select details from public.mod_actions where action = 'mod_ban_deleted'),
  jsonb_build_object('report_id', :ghost_report, 'nickname', 'sa_ghost'), 'with the report and the nickname, no hash');
select tests.create_auth_user(880001) as ghost2 \gset
select tests.login_as(:'ghost2');
select throws_ok($$select public.claim_nickname('sa_ghost')$$, 'P0001', 'banned', 'the same GitHub account cannot come back');
select tests.logout();

-- rank: a deleted moderator needs an admin, as a live one does
select tests.create_auth_user(880002) as exmod \gset
select tests.login_as(:'exmod');
select public.claim_nickname('sa_exmod');
select tests.logout();
update public.profiles set role = 'moderator' where id = :'exmod';
insert into public.reports (reporter_id, target_id, reason, snapshot)
values (:'rep', :'exmod', 'about the moderator', '{}') returning id as exmod_report \gset
select tests.login_as(:'exmod');
select public.delete_my_account();
select tests.logout();
select tests.login_as(:'modx');
select throws_ok(format($$select public.mod_ban_deleted(%s, 'x')$$, :exmod_report), 'P0001', 'forbidden',
  'a moderator cannot ban a deleted moderator');
select tests.logout();
select tests.login_as(:'adm');
select lives_ok(format($$select public.mod_ban_deleted(%s, 'x')$$, :exmod_report), 'an admin can');
select tests.logout();
update public.profiles set banned_at = now() where id = :'modx';
select tests.login_as(:'modx');
select throws_ok(format($$select public.mod_ban_deleted(%s, 'x')$$, :ghost_report), 'P0001', 'banned', 'a banned moderator cannot');
select tests.logout();
update public.profiles set banned_at = null where id = :'modx';

-- 6. coming back within 30 days re-attaches reports and the moderation log --------------------------
select tests.create_auth_user(880003) as rev \gset
select tests.login_as(:'rev');
select public.claim_nickname('sa_revenant');
select tests.logout();
insert into public.reports (reporter_id, target_id, reason, snapshot)
values (:'rep', :'rev', 'about the revenant', '{}') returning id as rev_report \gset
insert into public.mod_actions (actor_id, target_id, action) values (:'modx', :'rev', 'mod_mute');
select tests.login_as(:'rev');
select public.delete_my_account();
select tests.logout();
select tests.create_auth_user(880003) as rev2 \gset
select tests.login_as(:'rev2');
select is((public.claim_nickname('sa_revenant')).nickname::text, 'sa_revenant', 'the account comes back');
select tests.logout();
select is((select target_id from public.reports where id = :rev_report), :'rev2'::uuid, 'its report points at the new profile');
select is((select target_id from public.mod_actions where action = 'mod_mute' and actor_id = :'modx'), :'rev2'::uuid,
  'and so does the moderation log');
select is((select row(report_ids, old_id)::text from private.account_memory where github_id_hash = private.github_hash(880003)),
  row('{}'::bigint[], null::uuid)::text, 'the memory hands both over once');
select is((select count(*)::int from public.reports where target_id = :'rev2' and id <> :rev_report), 0,
  'no other report is attached');
select tests.login_as(:'modx');
select throws_ok(format($$select public.mod_ban_deleted(%s, 'x')$$, :rev_report), 'P0001', 'not_found',
  'a returned account is banned with mod_ban, not mod_ban_deleted');
select lives_ok(format($$select public.mod_ban(%L, 'spam')$$, :'rev2'), 'which works on the new profile');
select tests.logout();
select tests.login_as(:'rev2');
select public.delete_my_account();
select tests.logout();
select is((select report_ids from private.account_memory where github_id_hash = private.github_hash(880003)),
  array[:rev_report]::bigint[], 'a second deletion remembers the report again');
select is((select count(*)::int from public.banned_github_ids where github_id_hash = private.github_hash(880003)), 1,
  'and a banned account still leaves its ban behind');

-- 7. privileges -------------------------------------------------------------------------------------
select is(has_function_privilege('anon', 'public.mod_ban_deleted(bigint, text)', 'execute'), false, 'anon cannot call mod_ban_deleted');
select is(has_function_privilege('authenticated', 'public.mod_ban_deleted(bigint, text)', 'execute'), true, 'authenticated can');
select is((select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname in ('join_room', 'heartbeat', 'mod_ban', 'claim_nickname',
             'delete_my_account', 'admin_unban_github_id', 'mod_ban_deleted')), 7, 'no overloads were left behind');
select is(has_function_privilege('anon', 'public.mod_ban(uuid, text)', 'execute'), false, 'mod_ban keeps its grants');

select * from finish();
rollback;
