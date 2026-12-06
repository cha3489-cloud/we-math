-- Student portal overview (self-only next lesson + 28-day learning record summary) and a protected,
-- expiring guardian share link for exactly one approved daily report revision. Additive.
--
-- Boundary:
--   * Operational student identity is public.students.id, resolved ONLY through
--     private.student_for_current_user() (students.account_profile_id = auth.uid(), active/returning,
--     not suspended, PIN already changed). Never by name or phone. Legacy profile-keyed assignments
--     are untouched and not read here.
--   * public.student_portal_overview() returns counts, dates and the next lesson time only: no names,
--     phones, internal UUIDs, notes, internal_note, consultation or other students' data.
--   * Share links: the raw token (32 random bytes from pgcrypto, base64url, 43 chars) is returned once to
--     the issuing admin and never stored; only its sha256 is kept in private.daily_report_shares. A share
--     is bound to (message_id, exact revision, exact body hash) of an approved daily report and is only
--     readable while unexpired, unrevoked and still matching the message.
--   * The anon read RPC returns a narrow allowlist and a single 'unavailable' result for every failure
--     (unknown, malformed, expired, revoked, changed), so callers cannot probe link state.
--   * No provider/Solapi call or delivery is introduced. Issuing a link is not sending it.

-- Supabase installs pgcrypto in the "extensions" schema. Fail fast at migration time instead of
-- trying to create an extension from an application migration or failing at the first link issue.
do $$ begin perform extensions.gen_random_bytes(1); end $$;

-- ── student portal overview ─────────────────────────────────────────────────
-- Window: the 28 KST calendar days ending today (today and the 27 days before it).
-- Attendance counts only past, non-cancelled class sessions (ended at or before p_now) that started in
-- the window. Plan days: published plans in the window with at least one non-note item; completed when
-- every non-note item is teacher-confirmed. Redo: redo items in those published plans.
create function private.student_portal_overview_at(p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_student uuid;
  v_today date;
  v_from date;
  v_window_start timestamptz;
  v_next jsonb;
  v_attendance jsonb;
  v_plans jsonb;
  v_redo jsonb;
begin
  if auth.uid() is null then raise exception 'login required' using errcode = '42501'; end if;
  if p_now is null then raise exception 'time required' using errcode = '22023'; end if;
  v_student := private.student_for_current_user();
  if v_student is null then return jsonb_build_object('status', 'unlinked'); end if;

  v_today := private.kst_date(p_now);
  v_from := v_today - 27;
  v_window_start := v_from::timestamp at time zone 'Asia/Seoul';

  -- Today's lesson still in progress counts as the next one until it ends.
  select jsonb_build_object('starts_at', cs.starts_at, 'ends_at', cs.ends_at) into v_next
  from public.attendance_records ar
  join public.class_sessions cs on cs.id = ar.class_session_id
  where ar.student_id = v_student
    and cs.status = 'scheduled'
    and ar.status in ('scheduled', 'present', 'late')
    and cs.ends_at > p_now
  order by cs.starts_at, cs.id
  limit 1;

  select jsonb_build_object(
    'eligible', count(*),
    'attended', count(*) filter (where ar.status in ('present', 'late')),
    'late', count(*) filter (where ar.status = 'late'),
    'absent', count(*) filter (where ar.status = 'absent'),
    'excused', count(*) filter (where ar.status = 'excused')
  ) into v_attendance
  from public.attendance_records ar
  join public.class_sessions cs on cs.id = ar.class_session_id
  where ar.student_id = v_student
    and cs.status <> 'cancelled'
    and ar.status in ('present', 'late', 'absent', 'excused')
    and cs.starts_at >= v_window_start
    and cs.ends_at <= p_now;

  with plan_work as (
    select p.id,
      count(*) filter (where i.item_type <> 'note') as work_items,
      count(*) filter (where i.item_type <> 'note' and i.teacher_status = 'confirmed') as confirmed_items
    from public.daily_learning_plans p
    join public.daily_learning_plan_items i on i.plan_id = p.id
    where p.student_id = v_student and p.status = 'published' and p.plan_date between v_from and v_today
    group by p.id
  )
  select jsonb_build_object(
    'planned_days', count(*) filter (where work_items > 0),
    'completed_days', count(*) filter (where work_items > 0 and confirmed_items = work_items)
  ) into v_plans
  from plan_work;

  select jsonb_build_object(
    'confirmed', count(*) filter (where i.teacher_status = 'confirmed'),
    'total', count(*)
  ) into v_redo
  from public.daily_learning_plans p
  join public.daily_learning_plan_items i on i.plan_id = p.id
  where p.student_id = v_student and p.status = 'published' and p.plan_date between v_from and v_today
    and i.item_type = 'redo';

  return jsonb_build_object(
    'status', 'ready',
    'as_of_date', v_today,
    'from_date', v_from,
    'window_days', 28,
    'next_session', v_next,
    'attendance', v_attendance,
    'plans', v_plans,
    'redo', v_redo
  );
end;
$$;

create function public.student_portal_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return private.student_portal_overview_at(now());
end;
$$;

-- ── guardian share links ────────────────────────────────────────────────────
create table private.daily_report_shares (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references public.parent_messages(id) on delete restrict,
  revision integer not null check (revision > 0),
  body_hash text not null check (body_hash ~ '^[0-9a-f]{64}$'),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  use_count integer not null default 0 check (use_count >= 0),
  first_used_at timestamptz,
  last_used_at timestamptz,
  created_by uuid not null references public.profiles(id) on delete restrict,
  created_at timestamptz not null default now(),
  check (expires_at > created_at and expires_at <= created_at + interval '14 days'),
  check ((use_count = 0) = (first_used_at is null)),
  check ((first_used_at is null) = (last_used_at is null)),
  check (last_used_at is null or last_used_at >= first_used_at)
);
create index daily_report_shares_active_message_idx on private.daily_report_shares (message_id) where revoked_at is null;
alter table private.daily_report_shares enable row level security;

-- Defense in depth below the RPCs: a share can only point at an approved daily report's exact
-- (revision, body hash); afterwards only revocation and use counters may change.
create function private.guard_daily_report_share()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_message public.parent_messages%rowtype;
begin
  if tg_op in ('DELETE', 'TRUNCATE') then
    raise exception 'daily report share history is immutable' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    select * into v_message from public.parent_messages where id = new.message_id;
    if v_message.id is null or v_message.message_type <> 'daily_report'
       or v_message.status not in ('approved', 'queued', 'sent', 'delivered', 'failed')
       or v_message.approved_at is null
       or v_message.daily_report_revision is distinct from new.revision
       or v_message.daily_report_body_hash is distinct from new.body_hash then
      raise exception 'approved daily report revision required' using errcode = '23514';
    end if;
    new.revoked_at := null;
    new.use_count := 0;
    new.first_used_at := null;
    new.last_used_at := null;
    return new;
  end if;
  if (new.id, new.message_id, new.revision, new.body_hash, new.token_hash, new.expires_at, new.created_by, new.created_at)
     is distinct from (old.id, old.message_id, old.revision, old.body_hash, old.token_hash, old.expires_at, old.created_by, old.created_at) then
    raise exception 'daily report share identity is immutable' using errcode = '42501';
  end if;
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    raise exception 'daily report share revocation is final' using errcode = '23514';
  end if;
  if new.use_count < old.use_count then
    raise exception 'daily report share use count cannot go backwards' using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger guard_daily_report_shares before insert or update or delete on private.daily_report_shares
  for each row execute function private.guard_daily_report_share();
create trigger guard_daily_report_shares_truncate before truncate on private.daily_report_shares
  for each statement execute function private.guard_daily_report_share();

-- 32 random bytes → unpadded base64url: 42 free characters plus a final character whose two low bits
-- are zero. Anything else (padding, '+', '/', whitespace, other lengths) is not a token.
create function private.daily_report_share_token_valid(p_token text)
returns boolean
language sql
immutable
set search_path = ''
as $$ select p_token is not null and p_token ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$' $$;

create function private.daily_report_share_token_hash(p_token text)
returns text
language sql
immutable
set search_path = ''
as $$ select encode(sha256(convert_to(p_token, 'UTF8')), 'hex') $$;

create function private.daily_report_share_new_token()
returns text
language sql
volatile
set search_path = ''
as $$ select translate(rtrim(encode(extensions.gen_random_bytes(32), 'base64'), '='), '+/', '-_') $$;

-- Re-issuing revokes every earlier link of the message: a raw token is never recoverable, so the
-- admin always receives a fresh one and the old one stops working.
create function private.issue_daily_report_share_at(
  p_message_id uuid, p_expected_revision integer, p_expected_body_hash text, p_expires_at timestamptz, p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.parent_messages%rowtype;
  v_expires timestamptz;
  v_token text;
  v_revoked integer;
begin
  perform private.daily_report_require_admin();
  if p_message_id is null or p_expected_revision is null or p_expected_body_hash is null or p_now is null then
    raise exception 'expected revision and body hash required' using errcode = '22023';
  end if;
  v_expires := coalesce(p_expires_at, p_now + interval '14 days');
  if v_expires <= p_now or v_expires > p_now + interval '14 days' then
    raise exception 'invalid share expiry' using errcode = '22023';
  end if;
  v_row := private.daily_report_lock(p_message_id);
  if v_row.status not in ('approved', 'queued', 'sent', 'delivered', 'failed') or v_row.approved_at is null then
    raise exception 'approved daily report required' using errcode = '23514';
  end if;
  if v_row.daily_report_revision <> p_expected_revision or v_row.daily_report_body_hash <> p_expected_body_hash then
    raise exception 'daily report revision changed' using errcode = '40001';
  end if;

  update private.daily_report_shares set revoked_at = p_now where message_id = v_row.id and revoked_at is null;
  get diagnostics v_revoked = row_count;

  v_token := private.daily_report_share_new_token();
  if not private.daily_report_share_token_valid(v_token) then
    raise exception 'share token generation failed' using errcode = 'XX000';
  end if;
  insert into private.daily_report_shares (message_id, revision, body_hash, token_hash, expires_at, created_by, created_at)
  values (v_row.id, v_row.daily_report_revision, v_row.daily_report_body_hash, private.daily_report_share_token_hash(v_token),
          v_expires, auth.uid(), p_now);

  -- Evidence only: no token, token hash, body, name or phone.
  insert into public.operations_audit (entity, entity_id, action, before_data, after_data, actor_id, actor_kind, occurred_at)
  values ('daily_report_share', v_row.id, 'INSERT', null, jsonb_build_object(
    'event', 'share_issued', 'status', v_row.status, 'revision', v_row.daily_report_revision,
    'body_hash', v_row.daily_report_body_hash, 'expires_at', v_expires, 'revoked_previous', v_revoked
  ), auth.uid(), 'admin', p_now);

  return jsonb_build_object('token', v_token, 'expires_at', v_expires);
end;
$$;

create function private.revoke_daily_report_shares_at(p_message_id uuid, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.parent_messages%rowtype;
  v_revoked integer;
begin
  perform private.daily_report_require_admin();
  if p_message_id is null or p_now is null then raise exception 'message id required' using errcode = '22023'; end if;
  v_row := private.daily_report_lock(p_message_id);
  update private.daily_report_shares set revoked_at = p_now where message_id = v_row.id and revoked_at is null;
  get diagnostics v_revoked = row_count;
  insert into public.operations_audit (entity, entity_id, action, before_data, after_data, actor_id, actor_kind, occurred_at)
  values ('daily_report_share', v_row.id, 'UPDATE', null, jsonb_build_object(
    'event', 'share_revoked', 'status', v_row.status, 'revision', v_row.daily_report_revision, 'revoked_count', v_revoked
  ), auth.uid(), 'admin', p_now);
  return jsonb_build_object('result', 'revoked', 'revoked_count', v_revoked);
end;
$$;

create function private.read_shared_daily_report_at(p_token text, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_unavailable constant jsonb := jsonb_build_object('status', 'unavailable');
  v_share private.daily_report_shares%rowtype;
  v_message public.parent_messages%rowtype;
  v_name text;
  v_lesson date;
begin
  if p_now is null or not private.daily_report_share_token_valid(p_token) then return v_unavailable; end if;
  select * into v_share from private.daily_report_shares
    where token_hash = private.daily_report_share_token_hash(p_token) for update;
  if v_share.id is null or v_share.revoked_at is not null or v_share.expires_at <= p_now then return v_unavailable; end if;
  select * into v_message from public.parent_messages where id = v_share.message_id;
  if v_message.id is null or v_message.message_type <> 'daily_report'
     or v_message.status not in ('approved', 'queued', 'sent', 'delivered', 'failed')
     or v_message.approved_at is null
     or v_message.daily_report_revision is distinct from v_share.revision
     or v_message.daily_report_body_hash is distinct from v_share.body_hash
     or private.daily_report_hash(v_message.rendered_body) is distinct from v_share.body_hash then
    return v_unavailable;
  end if;
  select st.name, c.lesson_date into v_name, v_lesson
    from public.students st, public.session_checkins c
    where st.id = v_message.student_id and c.id = v_message.session_checkin_id;
  if v_name is null or v_lesson is null then return v_unavailable; end if;

  update private.daily_report_shares
    set use_count = use_count + 1,
        first_used_at = coalesce(first_used_at, p_now),
        last_used_at = greatest(coalesce(last_used_at, p_now), p_now)
    where id = v_share.id;

  return jsonb_build_object(
    'status', 'ready',
    'student_display_name', v_name,
    'lesson_date', v_lesson,
    'rendered_body', v_message.rendered_body,
    'revision', v_message.daily_report_revision,
    'approved_at', v_message.approved_at
  );
end;
$$;

create function public.admin_issue_daily_report_share(
  p_message_id uuid, p_expected_revision integer, p_expected_body_hash text, p_expires_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.issue_daily_report_share_at(p_message_id, p_expected_revision, p_expected_body_hash, p_expires_at, now());
end;
$$;

create function public.admin_revoke_daily_report_shares(p_message_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.revoke_daily_report_shares_at(p_message_id, now());
end;
$$;

create function public.read_shared_daily_report(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.read_shared_daily_report_at(p_token, now());
end;
$$;

-- ── privileges ──────────────────────────────────────────────────────────────
-- authenticated: the self-only student overview and the admin share RPCs (admin checked inside).
-- anon: the share read RPC only. Nothing for service_role. The share table and every private helper
-- are unreachable from every API role.
do $$
declare
  fn text;
  r text;
begin
  foreach fn in array array[
    'public.student_portal_overview()',
    'public.admin_issue_daily_report_share(uuid, integer, text, timestamptz)',
    'public.admin_revoke_daily_report_shares(uuid)',
    'public.read_shared_daily_report(text)'
  ] loop
    execute 'revoke all on function ' || fn || ' from public';
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute 'revoke all on function ' || fn || ' from ' || r; end if;
    end loop;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'grant execute on function public.student_portal_overview() to authenticated';
    execute 'grant execute on function public.admin_issue_daily_report_share(uuid, integer, text, timestamptz) to authenticated';
    execute 'grant execute on function public.admin_revoke_daily_report_shares(uuid) to authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'grant execute on function public.read_shared_daily_report(text) to anon';
  end if;

  execute 'revoke all on table private.daily_report_shares from public';
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute 'revoke all on table private.daily_report_shares from ' || r; end if;
  end loop;

  foreach fn in array array[
    'private.student_portal_overview_at(timestamptz)',
    'private.guard_daily_report_share()',
    'private.daily_report_share_token_valid(text)',
    'private.daily_report_share_token_hash(text)',
    'private.daily_report_share_new_token()',
    'private.issue_daily_report_share_at(uuid, integer, text, timestamptz, timestamptz)',
    'private.revoke_daily_report_shares_at(uuid, timestamptz)',
    'private.read_shared_daily_report_at(text, timestamptz)'
  ] loop
    execute 'revoke all on function ' || fn || ' from public';
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute 'revoke all on function ' || fn || ' from ' || r; end if;
    end loop;
  end loop;
end;
$$;
