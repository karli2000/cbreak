-- Security analysis (2026-12-27), the database part. Six changes:
--
-- 1. Deleting an account no longer ends a pending ban. Reports point at a profile
--    (on delete set null), so a person who deleted their account before a moderator
--    got to the report could not be banned, and came back with a clean record.
--    private.account_memory (30 days, by GitHub id hash) now also keeps the role, the
--    old account id and the ids of the reports about the account. A first claim by the
--    same GitHub account re-attaches those reports and the moderation log to the new
--    profile; until then mod_ban_deleted(report_id, reason) bans the GitHub id.
-- 2. Joins and leaves could be used to fill a room with "joined"/"left" lines (30 joins
--    a minute, each with a leave). Entering a room is now limited to 6 a minute per person
--    (rate_limited beyond that); a live member joining again is not an entry. Nothing is
--    ever silent: every entry and every leave is announced as before.
-- 3. heartbeat and join_room stored a row for every session id a client sent. At most
--    20 session rows per account now; a session beyond that is served without a row.
-- 4. admin_unban_github_id wrote the sha256 of the GitHub id into mod_actions.details,
--    which moderators read. GitHub ids are small numbers, so the hash is the id for
--    anyone who tries them all. No longer logged, and removed from old rows.
-- 5. Open reports were kept for ever. They now go 90 days after they were filed.
-- 6. mod_ban on a profile that was deleted while the call waited for it answered as if it
--    had banned someone. It answers not_found now.

-- 1. account memory: role, old id, reports ---------------------------------------------------------

alter table private.account_memory
  add column role public.app_role,
  add column old_id uuid,
  add column report_ids bigint[] not null default '{}';

create or replace function public.delete_my_account() returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); p public.profiles; o public.occupancy;
begin
  if uid is null then raise exception 'not_authenticated'; end if;
  select * into p from public.profiles where id = uid for update;
  if found and p.github_id is not null then
    if p.banned_at is not null then
      insert into public.banned_github_ids (github_id_hash, banned_at, reason)
      values (private.github_hash(p.github_id), p.banned_at, p.ban_reason)
      on conflict do nothing;
    end if;
    -- the reports about this account lose their target with the profile; the memory keeps
    -- their ids (the newest 500), so they can be acted on or handed to a returning account
    insert into private.account_memory as am
      (github_id_hash, nickname, nickname_changed_at, muted_until, deleted_at, role, old_id, report_ids)
    values (private.github_hash(p.github_id), p.nickname, p.nickname_changed_at, p.muted_until, now(),
            p.role, uid,
            coalesce((select array_agg(x.id order by x.id)
                      from (select r.id from public.reports r where r.target_id = uid
                            order by r.id desc limit 500) x), '{}'))
    on conflict (github_id_hash) do update
      set nickname = excluded.nickname, nickname_changed_at = excluded.nickname_changed_at,
          muted_until = excluded.muted_until, deleted_at = excluded.deleted_at,
          role = excluded.role, old_id = excluded.old_id, report_ids = excluded.report_ids;
  end if;
  if found then
    perform pg_advisory_xact_lock(hashtext('occ:' || uid::text));
    delete from public.occupancy where user_id = uid returning * into o;
    if found and o.last_seen > now() - interval '90 seconds' then
      perform private.announce(o.room, o.instance, 'leave', uid);
    end if;
  end if;
  delete from auth.users where id = uid;
end $$;

-- body from 20261117000100; a first claim locks the memory row and takes over what it holds
create or replace function public.claim_nickname(nick text) returns public.profiles
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  n text := lower(coalesce(nick, ''));
  p public.profiles;
  gh bigint;
  hash text;
  mem private.account_memory;
  cname text;
  has_profile boolean;
begin
  if uid is null then raise exception 'not_authenticated'; end if;

  select * into p from public.profiles where id = uid for update;
  has_profile := found; -- later lookups overwrite `found`
  if has_profile and p.banned_at is not null then raise exception 'banned'; end if;

  if n !~ '^[a-z0-9_-]{3,20}$' then raise exception 'nickname_invalid'; end if;
  if private.reserved_nickname(n) then raise exception 'nickname_reserved'; end if;

  -- unchanged name: no-op
  if has_profile and p.nickname is not null and p.nickname = n::extensions.citext then
    return p;
  end if;

  if has_profile and p.nickname is not null
     and p.nickname_changed_at is not null
     and p.nickname_changed_at > now() - interval '30 days' then
    raise exception 'nickname_change_too_soon';
  end if;

  if has_profile then
    hash := private.github_hash(p.github_id);
  else
    select i.provider_id::bigint into gh
    from auth.identities i where i.user_id = uid and i.provider = 'github' limit 1;
    -- every account is a GitHub account: bans and the account memory are keyed by its id
    if gh is null then raise exception 'github_required'; end if;
    hash := private.github_hash(gh);
    -- locked before the ban check: mod_ban_deleted takes the same lock, so a ban of the deleted
    -- account and its return cannot cross (whichever is second sees the other's result)
    select * into mem from private.account_memory am where am.github_id_hash = hash for update;
    if exists (select 1 from public.banned_github_ids b where b.github_id_hash = hash) then
      raise exception 'banned';
    end if;
    -- the rename cool-down of a deleted account carries over to its new profile
    if mem.nickname_changed_at is not null and mem.nickname_changed_at > now() - interval '30 days'
       and mem.nickname is distinct from n::extensions.citext then
      raise exception 'nickname_change_too_soon';
    end if;
  end if;

  if exists (select 1 from public.profiles where nickname = n::extensions.citext and id <> uid)
     or private.nickname_held(n, hash) then
    raise exception 'nickname_taken';
  end if;

  begin
    if has_profile then
      update public.profiles set nickname = n, nickname_changed_at = now()
      where id = uid returning * into p;
    else
      insert into public.profiles (id, github_id, nickname, nickname_changed_at, muted_until)
      values (uid, gh, n, mem.nickname_changed_at,
              case when mem.muted_until > now() then mem.muted_until end)
      returning * into p;
    end if;
  exception when unique_violation then
    get stacked diagnostics cname = constraint_name;
    if cname = 'profiles_nickname_key' then
      raise exception 'nickname_taken';
    end if;
    raise;
  end;

  -- back within 30 days: the reports about the deleted account and its moderation log
  -- belong to this profile again, so deleting an account does not wipe the record
  if not has_profile and mem.github_id_hash is not null then
    update public.reports r set target_id = uid
    where r.id = any(mem.report_ids) and r.target_id is null;
    if mem.old_id is not null then
      update public.mod_actions a set target_id = uid where a.target_id = mem.old_id;
    end if;
    update private.account_memory am set report_ids = '{}', old_id = null
    where am.github_id_hash = hash;
  end if;
  return p;
end $$;

-- A report about an account that deleted itself: ban the GitHub id behind it. Works while the
-- account memory exists (30 days) and the account has not come back (then the report points at
-- the new profile and mod_ban applies). Lifting it: admin_unban_github_id.
create function public.mod_ban_deleted(report_id bigint, reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare mem private.account_memory; mine public.app_role;
begin
  perform private.require_rank_over(null, 'moderator');
  if char_length(coalesce(reason, '')) > 2000 then raise exception 'too_long'; end if;
  select am.* into mem from private.account_memory am
  where mod_ban_deleted.report_id = any(am.report_ids)
    and exists (select 1 from public.reports r
                where r.id = mod_ban_deleted.report_id and r.target_id is null)
  for update of am;
  if not found then raise exception 'not_found'; end if;
  -- the rank rule of every moderation call: strictly above the target's role
  select p.role into mine from public.profiles p where p.id = auth.uid();
  if mine <= coalesce(mem.role, 'user') then raise exception 'forbidden'; end if;
  -- as mod_ban on a banned profile: a repeat renews time and reason
  insert into public.banned_github_ids as b (github_id_hash, banned_at, reason)
  values (mem.github_id_hash, now(), left(nullif(private.clean_text(reason), ''), 500))
  on conflict (github_id_hash) do update set banned_at = excluded.banned_at, reason = excluded.reason;
  -- never the hash: moderators read this table
  perform private.log_action(mem.old_id, 'mod_ban_deleted', reason,
    jsonb_build_object('report_id', report_id, 'nickname', mem.nickname::text));
end $$;
revoke execute on function public.mod_ban_deleted(bigint, text) from public, anon;
grant execute on function public.mod_ban_deleted(bigint, text) to authenticated;

-- 2. + 3. join_room, heartbeat ----------------------------------------------------------------------

-- body from 20261117000100; entries are limited, the session row is capped
create or replace function public.join_room(room_slug text, session_id uuid default null, prefer_instance int default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  p public.profiles;
  r public.rooms;
  old public.occupancy;
  inst int;
  n int;
begin
  if uid is null then raise exception 'not_authenticated'; end if;
  select * into p from public.profiles where id = uid;
  if not found then raise exception 'no_profile'; end if;
  if p.banned_at is not null then raise exception 'banned'; end if;
  if p.rules_accepted_at is null then raise exception 'rules_not_accepted'; end if;
  select * into r from public.rooms where slug = room_slug;
  if not found then raise exception 'not_found'; end if;
  if not r.is_open then raise exception 'room_closed'; end if;

  -- a helper joins a few times per break at most; a loop would serialize every join on the room lock
  perform private.bump_limit('join', interval '1 minute', 30);

  -- lock order everywhere: per-user lock first, then the per-room lock
  perform pg_advisory_xact_lock(hashtext('occ:' || uid::text));

  select * into old from public.occupancy o where o.user_id = uid;

  -- Entering a room (anything but a live member of it joining again) is announced to the room,
  -- and so is the leave that follows: at most 6 entries a minute, so one account cannot fill a
  -- room with joined/left lines. Checked before the room lock, so a refused call stays cheap.
  if old.user_id is null or old.room <> room_slug
     or old.last_seen <= now() - interval '90 seconds' then
    perform private.bump_limit('enter', interval '1 minute', 6);
  end if;

  perform pg_advisory_xact_lock(hashtext('room:' || room_slug));

  -- a caller who is already live in this room keeps their instance
  select o.instance into inst
  from public.occupancy o
  where o.user_id = uid and o.room = room_slug
    and o.last_seen > now() - interval '90 seconds';

  -- back for another break: the instance the client was in last, while it still has other live
  -- people and room to spare (an empty instance is never picked by number, so nobody opens a
  -- private side room)
  if inst is null and prefer_instance is not null and prefer_instance >= 1 then
    select count(*) into n from public.occupancy o
    where o.room = room_slug and o.instance = prefer_instance and o.user_id <> uid
      and o.last_seen > now() - interval '90 seconds';
    if n between 1 and 49 then inst := prefer_instance; end if;
  end if;

  if inst is null then
    -- fullest live instance with space; the caller's own row does not count
    select o.instance into inst
    from public.occupancy o
    where o.room = room_slug and o.user_id <> uid
      and o.last_seen > now() - interval '90 seconds'
    group by o.instance
    having count(*) < 50
    order by count(*) desc, o.instance asc
    limit 1;

    if inst is null then
      -- smallest positive integer with no live occupants
      select g into inst
      from generate_series(1, (
        select count(distinct o2.instance)::int + 1 from public.occupancy o2
        where o2.room = room_slug and o2.user_id <> uid
          and o2.last_seen > now() - interval '90 seconds')) g
      where not exists (
        select 1 from public.occupancy o
        where o.room = room_slug and o.instance = g and o.user_id <> uid
          and o.last_seen > now() - interval '90 seconds')
      order by g limit 1;
    end if;
  end if;

  insert into public.occupancy (user_id, room, instance, last_seen)
  values (uid, room_slug, inst, now())
  on conflict (user_id) do update
    set room = excluded.room, instance = excluded.instance, last_seen = excluded.last_seen;

  -- at most 20 session rows per account (we hold the user lock): a session beyond that has no
  -- row, so its leave ends nothing while another session is live
  if session_id is not null then
    update public.occupancy_sessions s set last_seen = now()
    where s.user_id = uid and s.session_id = join_room.session_id;
    if not found and (select count(*) from public.occupancy_sessions s where s.user_id = uid) < 20 then
      insert into public.occupancy_sessions (user_id, session_id, last_seen)
      values (uid, join_room.session_id, now());
    end if;
  end if;

  -- announce a new or moved person; a stale row in the same instance was never announced as gone
  if old.user_id is null or old.room <> room_slug or old.instance <> inst then
    if old.user_id is not null and old.last_seen > now() - interval '90 seconds' then
      perform private.announce(old.room, old.instance, 'leave', uid);
    end if;
    perform private.announce(room_slug, inst, 'join', uid);
  end if;

  select count(*) into n from public.occupancy o
  where o.room = room_slug and o.instance = inst
    and o.last_seen > now() - interval '90 seconds';

  return jsonb_build_object('room', room_slug, 'instance', inst,
    'topic', 'room:' || room_slug || ':' || inst, 'here', n);
end $$;

-- body from 20261113000200 (as amended by 20261111000900's room_closed); the session row is capped
create or replace function public.heartbeat(session_id uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  p public.profiles;
  o public.occupancy;
  n int;
begin
  if uid is null then raise exception 'not_authenticated'; end if;
  select * into p from public.profiles where id = uid;
  if not found then raise exception 'no_profile'; end if;
  if p.banned_at is not null then raise exception 'banned'; end if;

  -- serialize with join_room / leave_room of the same user (before the room lock below)
  perform pg_advisory_xact_lock(hashtext('occ:' || uid::text));

  select * into o from public.occupancy where user_id = uid;
  if not found then raise exception 'not_in_room'; end if;
  if not exists (select 1 from public.rooms r where r.slug = o.room and r.is_open) then
    raise exception 'room_closed';
  end if;

  if o.last_seen <= now() - interval '90 seconds' then
    -- stale row: re-check capacity under the same lock as join_room
    perform pg_advisory_xact_lock(hashtext('room:' || o.room));
    select count(*) into n from public.occupancy x
    where x.room = o.room and x.instance = o.instance and x.user_id <> uid
      and x.last_seen > now() - interval '90 seconds';
    if n >= 50 then raise exception 'not_in_room'; end if;
  end if;

  update public.occupancy set last_seen = now() where user_id = uid;
  if not found then raise exception 'not_in_room'; end if;
  -- at most 20 session rows per account, as in join_room
  if session_id is not null then
    update public.occupancy_sessions s set last_seen = now()
    where s.user_id = uid and s.session_id = heartbeat.session_id;
    if not found and (select count(*) from public.occupancy_sessions s where s.user_id = uid) < 20 then
      insert into public.occupancy_sessions (user_id, session_id, last_seen)
      values (uid, heartbeat.session_id, now());
    end if;
  end if;
  select count(*) into n from public.occupancy x
  where x.room = o.room and x.instance = o.instance
    and x.last_seen > now() - interval '90 seconds';
  return jsonb_build_object('room', o.room, 'instance', o.instance,
    'topic', 'room:' || o.room || ':' || o.instance, 'here', n);
end $$;

-- 4. no GitHub-id hash in the moderation log --------------------------------------------------------

create or replace function public.admin_unban_github_id(github_id bigint, reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform private.require_rank_over(null, 'admin');
  delete from public.banned_github_ids b where b.github_id_hash = private.github_hash(github_id);
  get diagnostics n = row_count;
  if n = 0 then raise exception 'not_found'; end if;
  perform private.log_action(null, 'admin_unban_github_id', reason);
end $$;

update public.mod_actions set details = details - 'github_id_hash' where details ? 'github_id_hash';

-- 5. open reports expire ----------------------------------------------------------------------------

-- body from 20261117000100; an open report goes 90 days after it was filed, and the account
-- memory is purged before the reports
create or replace function private.purge_expired() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare m int; o int := 0; r int; a int; rec record;
begin
  delete from public.messages where created_at < now() - interval '15 minutes';
  get diagnostics m = row_count;
  for rec in select x.user_id, x.room, x.instance from public.occupancy x
             where x.last_seen < now() - interval '90 seconds' loop
    delete from public.occupancy where user_id = rec.user_id;
    perform private.announce(rec.room, rec.instance, 'leave', rec.user_id);
    o := o + 1;
  end loop;
  delete from public.occupancy_sessions where last_seen < now() - interval '90 seconds';
  -- the memory before the reports: a first claim locks its memory row, then updates reports
  delete from private.account_memory
  where deleted_at < now() - interval '30 days' and (muted_until is null or muted_until < now());
  delete from public.reports
  where (status <> 'open' and handled_at < now() - interval '90 days')
     or (status = 'open' and created_at < now() - interval '90 days');
  get diagnostics r = row_count;
  delete from public.mod_actions where created_at < now() - interval '1 year';
  get diagnostics a = row_count;
  delete from private.rate_limits where window_start < now() - interval '1 day';
  return jsonb_build_object('messages', m, 'occupancy', o, 'reports', r, 'mod_actions', a);
end $$;

-- 6. mod_ban on a profile deleted meanwhile --------------------------------------------------------

-- body from 20261117000100. The rank check reads the profile without a lock; delete_my_account
-- holds its row lock until it commits, so the update below can wait for it and then find nothing.
create or replace function public.mod_ban(target uuid, reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare o public.occupancy; why text;
begin
  perform private.require_rank_over(target, 'moderator');
  if char_length(coalesce(reason, '')) > 2000 then raise exception 'too_long'; end if;
  why := left(nullif(private.clean_text(reason), ''), 500);
  update public.profiles set banned_at = now(), ban_reason = why where id = target;
  -- gone since the rank check: nothing was banned (mod_ban_deleted is for the report then)
  if not found then raise exception 'not_found'; end if;
  perform pg_advisory_xact_lock(hashtext('occ:' || target::text));
  select * into o from public.occupancy where user_id = target;
  if found then
    perform private.broadcast('room:' || o.room || ':' || o.instance, 'kicked',
      jsonb_build_object('user_id', target));
    delete from public.occupancy where user_id = target;
    if o.last_seen > now() - interval '90 seconds' then
      perform private.announce(o.room, o.instance, 'leave', target);
    end if;
  end if;
  perform private.log_action(target, 'mod_ban', reason);
end $$;
