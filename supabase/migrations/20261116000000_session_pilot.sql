-- Two-week session pilot MVP: student check-in / checkout taps, admin intervention queue and
-- aggregate-only pilot metrics. Additive and repository-only until the production migration gate.
--
-- Boundary:
--   * Default OFF. One singleton setting row; only an authorized admin toggles it (compare-and-set).
--   * Students are resolved ONLY through private.student_for_current_user() (Supabase auth UUID →
--     students.account_profile_id). Names are never used to identify anyone.
--   * lesson_date is always the Asia/Seoul calendar date of the server clock.
--   * Check-ins, checkouts and interventions are append-only: one check-in and one checkout per
--     student per KST lesson date (retry-safe, unique), interventions idempotent by request id.
--     Every write is audited in operations_audit; rows cannot be updated or deleted.
--   * Nothing here writes daily_learning_plans / daily_learning_plan_items. A plan change request is
--     a flag for the teacher; the student-submit → teacher-confirm → owner next-progress approval
--     flow of 20261115020000 stays the only way plan items change state.
--   * Metrics are aggregate-only (no ids, names or free text). No Notion or external calls.

-- ── audit attribution for student writes ────────────────────────────────────
-- Student taps are attributed as 'student' (never as 'admin') with their own auth UUID.
alter table public.operations_audit drop constraint operations_audit_actor_kind_check;
alter table public.operations_audit add constraint operations_audit_actor_kind_check
  check (actor_kind in ('admin', 'kiosk', 'system', 'makeup_selection', 'service', 'student'));

-- Writes happen only inside this migration's SECURITY DEFINER functions, which raise a
-- transaction-local marker ('admin' or 'student'). Browser roles have no write grants at all.
create function private.session_pilot_write_begin(p_actor text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_prev text := coalesce(current_setting('sequence.session_pilot_write', true), '');
begin
  if p_actor not in ('admin', 'student') then raise exception 'invalid pilot actor' using errcode = '22023'; end if;
  perform set_config('sequence.session_pilot_write', p_actor, true);
  return v_prev;
end;
$$;

create function private.session_pilot_write_end(p_prev text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  perform set_config('sequence.session_pilot_write', coalesce(p_prev, ''), true);
end;
$$;

create function private.guard_session_pilot_row()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if coalesce(current_setting('sequence.session_pilot_write', true), '') not in ('admin', 'student') then
    raise exception 'session pilot rows change only through server functions' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then
    raise exception 'session pilot rows are never deleted' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and tg_table_name <> 'session_pilot_settings' then
    raise exception 'session pilot records are immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;

create function private.audit_session_pilot_row()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text := case
    when auth.uid() is null then 'system'
    when current_setting('sequence.session_pilot_write', true) = 'student' then 'student'
    else 'admin' end;
begin
  insert into public.operations_audit (entity, entity_id, action, before_data, after_data, actor_id, actor_kind, occurred_at)
  values (tg_table_name, new.id, tg_op,
          case when tg_op = 'UPDATE' then to_jsonb(old) else null end,
          to_jsonb(new), auth.uid(), v_kind, now());
  return new;
end;
$$;

create function private.require_pilot_admin()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode = '42501'; end if;
end;
$$;

-- ── feature setting (singleton, default OFF) ────────────────────────────────
create table public.session_pilot_settings (
  id uuid primary key default gen_random_uuid(),
  singleton boolean not null default true unique check (singleton),
  enabled boolean not null default false,
  revision integer not null default 1 check (revision > 0),
  updated_by uuid references public.profiles(id) on delete restrict,
  updated_at timestamptz not null default now()
);
create trigger guard_session_pilot_settings before insert or update or delete on public.session_pilot_settings
  for each row execute function private.guard_session_pilot_row();
create trigger audit_session_pilot_settings after insert or update on public.session_pilot_settings
  for each row execute function private.audit_session_pilot_row();

do $$
declare
  v_prev text := private.session_pilot_write_begin('admin');
begin
  insert into public.session_pilot_settings (enabled) values (false);
  perform private.session_pilot_write_end(v_prev);
end;
$$;

alter table public.session_pilot_settings enable row level security;
create policy "admins read session pilot settings" on public.session_pilot_settings
  for select to authenticated using (public.is_admin());
revoke all on table public.session_pilot_settings from public, anon, authenticated;
grant select on table public.session_pilot_settings to authenticated;

create function private.session_pilot_enabled()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$ select coalesce((select enabled from public.session_pilot_settings where singleton), false) $$;

create function public.admin_session_pilot_setting()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_pilot_admin();
  return (select jsonb_build_object('enabled', s.enabled, 'revision', s.revision, 'updated_at', s.updated_at)
          from public.session_pilot_settings s where s.singleton);
end;
$$;

create function public.admin_set_session_pilot_enabled(p_enabled boolean, p_expected_revision integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_prev text;
  v_row public.session_pilot_settings%rowtype;
begin
  perform private.require_pilot_admin();
  if p_enabled is null then raise exception 'enabled flag required' using errcode = '22023'; end if;
  v_prev := private.session_pilot_write_begin('admin');
  update public.session_pilot_settings
    set enabled = p_enabled, revision = revision + 1, updated_by = auth.uid(), updated_at = now()
    where singleton and revision = p_expected_revision
    returning * into v_row;
  perform private.session_pilot_write_end(v_prev);
  if v_row.id is null then raise exception 'session pilot setting changed' using errcode = '40001'; end if;
  return jsonb_build_object('enabled', v_row.enabled, 'revision', v_row.revision, 'updated_at', v_row.updated_at);
end;
$$;

-- ── student check-in ────────────────────────────────────────────────────────
create table public.session_checkins (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  student_id uuid not null references public.students(id) on delete restrict,
  lesson_date date not null,
  attendance_id uuid references public.attendance_records(id) on delete restrict,
  plan_id uuid references public.daily_learning_plans(id) on delete restrict,
  plan_revision integer check (plan_revision is null or plan_revision > 0),
  homework_status text not null check (homework_status in ('complete', 'partial', 'not_done')),
  first_focus text not null check (first_focus in ('previous_errors', 'stuck_problem', 'concept', 'new_progress')),
  caution text not null check (caution in ('condition_marking', 'first_line', 'calculation_work', 'redo')),
  plan_response text check (plan_response in ('confirm', 'request_change')),
  problem_refs text check (problem_refs is null or char_length(problem_refs) between 1 and 60),
  client_reported_duration_seconds integer check (client_reported_duration_seconds is null or client_reported_duration_seconds between 0 and 3600),
  submitted_by uuid not null references public.profiles(id) on delete restrict,
  submitted_at timestamptz not null default now(),
  unique (student_id, lesson_date),
  check ((plan_id is null) = (plan_revision is null)),
  check ((plan_id is null) = (plan_response is null))
);
comment on column public.session_checkins.client_reported_duration_seconds is
  'Client-reported telemetry: seconds from the tablet showing the check-in to the submit tap, measured by the device clock. Not authoritative and not server-measured; only range-checked (0-3600). Aggregate pilot metrics only.';
create index session_checkins_lesson_date_idx on public.session_checkins (lesson_date, submitted_at);
create trigger guard_session_checkins before insert or update or delete on public.session_checkins
  for each row execute function private.guard_session_pilot_row();
create trigger audit_session_checkins after insert on public.session_checkins
  for each row execute function private.audit_session_pilot_row();
create trigger refresh_signal_session_checkins after insert on public.session_checkins
  for each row execute function private.emit_operations_refresh_event();

alter table public.session_checkins enable row level security;
create policy "admins read session checkins" on public.session_checkins
  for select to authenticated using (public.is_admin());
revoke all on table public.session_checkins from public, anon, authenticated;
grant select on table public.session_checkins to authenticated;

create function private.kst_date(p_now timestamptz)
returns date
language sql
immutable
set search_path = ''
as $$ select (p_now at time zone 'Asia/Seoul')::date $$;

-- Short problem references only: digits, letters, Hangul, and - , . ~ / ( ) and spaces.
create function private.normalize_problem_refs(p_refs text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v text := nullif(btrim(regexp_replace(coalesce(p_refs, ''), '\s+', ' ', 'g')), '');
begin
  if v is null then return null; end if;
  if char_length(v) > 60 or v !~ '^[0-9A-Za-z가-힣 ,.~/()-]+$' then
    raise exception 'invalid problem refs' using errcode = '22023';
  end if;
  return v;
end;
$$;

create function private.require_pilot_student()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_student uuid;
begin
  if auth.uid() is null then raise exception 'student account required' using errcode = '42501'; end if;
  if not private.session_pilot_enabled() then raise exception 'session pilot disabled' using errcode = '55000'; end if;
  v_student := private.student_for_current_user();
  if v_student is null then raise exception 'student account required' using errcode = '42501'; end if;
  return v_student;
end;
$$;

create function private.session_checkin_json(p_row public.session_checkins)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select case when p_row.id is null then null else jsonb_build_object(
    'id', p_row.id, 'lesson_date', p_row.lesson_date, 'homework_status', p_row.homework_status,
    'first_focus', p_row.first_focus, 'caution', p_row.caution, 'plan_revision', p_row.plan_revision,
    'plan_response', p_row.plan_response, 'problem_refs', p_row.problem_refs, 'submitted_at', p_row.submitted_at
  ) end
$$;

create function private.session_pilot_checkin_at(
  p_request_id uuid, p_homework_status text, p_first_focus text, p_caution text,
  p_plan_revision integer, p_plan_response text, p_problem_refs text, p_client_reported_duration_seconds integer, p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_student uuid := private.require_pilot_student();
  v_day date := private.kst_date(p_now);
  v_existing public.session_checkins%rowtype;
  v_plan public.daily_learning_plans%rowtype;
  v_refs text;
  v_attendance uuid;
  v_prev text;
  v_id uuid;
begin
  if p_request_id is null then raise exception 'request id required' using errcode = '22023'; end if;
  -- Serialize this student's same-day taps; the unique key is the final guard.
  perform 1 from public.students where id = v_student for update;
  select * into v_existing from public.session_checkins
    where request_id = p_request_id or (student_id = v_student and lesson_date = v_day)
    order by (student_id = v_student and lesson_date = v_day) desc limit 1;
  if v_existing.id is not null then
    if v_existing.student_id <> v_student then raise exception 'request id already used' using errcode = '22023'; end if;
    return jsonb_build_object('result', 'already_submitted', 'checkin_id', v_existing.id, 'lesson_date', v_existing.lesson_date);
  end if;

  if p_homework_status is null or p_homework_status not in ('complete', 'partial', 'not_done') then
    raise exception 'invalid homework status' using errcode = '22023'; end if;
  if p_first_focus is null or p_first_focus not in ('previous_errors', 'stuck_problem', 'concept', 'new_progress') then
    raise exception 'invalid first focus' using errcode = '22023'; end if;
  if p_caution is null or p_caution not in ('condition_marking', 'first_line', 'calculation_work', 'redo') then
    raise exception 'invalid caution' using errcode = '22023'; end if;
  if p_client_reported_duration_seconds is not null and p_client_reported_duration_seconds not between 0 and 3600 then
    raise exception 'invalid duration' using errcode = '22023'; end if;
  v_refs := private.normalize_problem_refs(p_problem_refs);

  select * into v_plan from public.daily_learning_plans
    where student_id = v_student and plan_date = v_day and status = 'published';
  if v_plan.id is null then
    if p_plan_response is not null then raise exception 'no published plan to confirm' using errcode = '22023'; end if;
  else
    if p_plan_response is null then raise exception 'plan response required' using errcode = '22023'; end if;
    if p_plan_response not in ('confirm', 'request_change') then raise exception 'invalid plan response' using errcode = '22023'; end if;
    if p_plan_revision is distinct from v_plan.source_revision then
      raise exception 'plan revision changed' using errcode = '40001';
    end if;
  end if;

  select r.id into v_attendance from public.attendance_records r
    join public.class_sessions cs on cs.id = r.class_session_id
    where r.student_id = v_student and private.kst_date(cs.starts_at) = v_day
      and cs.status <> 'cancelled' and r.status in ('present', 'late')
    order by cs.starts_at limit 1;

  v_prev := private.session_pilot_write_begin('student');
  insert into public.session_checkins (
    request_id, student_id, lesson_date, attendance_id, plan_id, plan_revision, homework_status, first_focus,
    caution, plan_response, problem_refs, client_reported_duration_seconds, submitted_by, submitted_at
  ) values (
    p_request_id, v_student, v_day, v_attendance, v_plan.id, v_plan.source_revision, p_homework_status, p_first_focus,
    p_caution, case when v_plan.id is null then null else p_plan_response end, v_refs, p_client_reported_duration_seconds, auth.uid(), p_now
  ) returning id into v_id;
  perform private.session_pilot_write_end(v_prev);
  return jsonb_build_object('result', 'submitted', 'checkin_id', v_id, 'lesson_date', v_day);
end;
$$;

create function public.student_submit_session_checkin(
  p_request_id uuid, p_homework_status text, p_first_focus text, p_caution text,
  p_plan_revision integer, p_plan_response text, p_problem_refs text, p_client_reported_duration_seconds integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.session_pilot_checkin_at(p_request_id, p_homework_status, p_first_focus, p_caution,
    p_plan_revision, p_plan_response, p_problem_refs, p_client_reported_duration_seconds, now());
end;
$$;

-- ── student checkout ────────────────────────────────────────────────────────
create table public.session_checkouts (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  checkin_id uuid not null unique references public.session_checkins(id) on delete restrict,
  student_id uuid not null references public.students(id) on delete restrict,
  lesson_date date not null,
  goal_status text not null check (goal_status in ('complete', 'partial', 'incomplete')),
  redo_result text not null check (redo_result in ('success', 'needs_help', 'none')),
  next_problem_refs text check (next_problem_refs is null or char_length(next_problem_refs) between 1 and 60),
  submitted_by uuid not null references public.profiles(id) on delete restrict,
  submitted_at timestamptz not null default now(),
  unique (student_id, lesson_date)
);
create trigger guard_session_checkouts before insert or update or delete on public.session_checkouts
  for each row execute function private.guard_session_pilot_row();
create trigger audit_session_checkouts after insert on public.session_checkouts
  for each row execute function private.audit_session_pilot_row();
create trigger refresh_signal_session_checkouts after insert on public.session_checkouts
  for each row execute function private.emit_operations_refresh_event();

alter table public.session_checkouts enable row level security;
create policy "admins read session checkouts" on public.session_checkouts
  for select to authenticated using (public.is_admin());
revoke all on table public.session_checkouts from public, anon, authenticated;
grant select on table public.session_checkouts to authenticated;

create function private.session_checkout_json(p_row public.session_checkouts)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select case when p_row.id is null then null else jsonb_build_object(
    'id', p_row.id, 'goal_status', p_row.goal_status, 'redo_result', p_row.redo_result,
    'next_problem_refs', p_row.next_problem_refs, 'submitted_at', p_row.submitted_at
  ) end
$$;

create function private.session_pilot_checkout_at(
  p_request_id uuid, p_goal_status text, p_redo_result text, p_next_problem_refs text, p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_student uuid := private.require_pilot_student();
  v_day date := private.kst_date(p_now);
  v_checkin public.session_checkins%rowtype;
  v_existing public.session_checkouts%rowtype;
  v_refs text;
  v_prev text;
  v_id uuid;
begin
  if p_request_id is null then raise exception 'request id required' using errcode = '22023'; end if;
  perform 1 from public.students where id = v_student for update;
  select * into v_existing from public.session_checkouts
    where request_id = p_request_id or (student_id = v_student and lesson_date = v_day)
    order by (student_id = v_student and lesson_date = v_day) desc limit 1;
  if v_existing.id is not null then
    if v_existing.student_id <> v_student then raise exception 'request id already used' using errcode = '22023'; end if;
    return jsonb_build_object('result', 'already_submitted', 'checkout_id', v_existing.id, 'lesson_date', v_existing.lesson_date);
  end if;
  select * into v_checkin from public.session_checkins where student_id = v_student and lesson_date = v_day;
  if v_checkin.id is null then raise exception 'check-in required before checkout' using errcode = '23514'; end if;
  if p_goal_status is null or p_goal_status not in ('complete', 'partial', 'incomplete') then
    raise exception 'invalid goal status' using errcode = '22023'; end if;
  if p_redo_result is null or p_redo_result not in ('success', 'needs_help', 'none') then
    raise exception 'invalid redo result' using errcode = '22023'; end if;
  v_refs := private.normalize_problem_refs(p_next_problem_refs);

  v_prev := private.session_pilot_write_begin('student');
  insert into public.session_checkouts (request_id, checkin_id, student_id, lesson_date, goal_status, redo_result, next_problem_refs, submitted_by, submitted_at)
  values (p_request_id, v_checkin.id, v_student, v_day, p_goal_status, p_redo_result, v_refs, auth.uid(), p_now)
  returning id into v_id;
  perform private.session_pilot_write_end(v_prev);
  return jsonb_build_object('result', 'submitted', 'checkout_id', v_id, 'lesson_date', v_day);
end;
$$;

create function public.student_submit_session_checkout(
  p_request_id uuid, p_goal_status text, p_redo_result text, p_next_problem_refs text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.session_pilot_checkout_at(p_request_id, p_goal_status, p_redo_result, p_next_problem_refs, now());
end;
$$;

-- ── admin interventions (append-only; latest row is the current record) ─────
create table public.session_interventions (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  checkin_id uuid not null references public.session_checkins(id) on delete restrict,
  student_id uuid not null references public.students(id) on delete restrict,
  lesson_date date not null,
  actual_progress text not null default '' check (char_length(actual_progress) <= 200),
  blocked_type text not null check (blocked_type in ('none', 'condition', 'concept')),
  blocked_note text not null default '' check (char_length(blocked_note) <= 300),
  redo_result text not null check (redo_result in ('success', 'needs_help', 'not_checked')),
  next_first_action text not null default '' check (char_length(next_first_action) <= 200),
  confirmed_homework text not null default '' check (char_length(confirmed_homework) <= 300),
  recorded_by uuid not null references public.profiles(id) on delete restrict,
  recorded_at timestamptz not null default now()
);
create index session_interventions_checkin_idx on public.session_interventions (checkin_id, recorded_at desc);
create trigger guard_session_interventions before insert or update or delete on public.session_interventions
  for each row execute function private.guard_session_pilot_row();
create trigger audit_session_interventions after insert on public.session_interventions
  for each row execute function private.audit_session_pilot_row();
create trigger refresh_signal_session_interventions after insert on public.session_interventions
  for each row execute function private.emit_operations_refresh_event();

alter table public.session_interventions enable row level security;
create policy "admins read session interventions" on public.session_interventions
  for select to authenticated using (public.is_admin());
revoke all on table public.session_interventions from public, anon, authenticated;
grant select on table public.session_interventions to authenticated;

create function private.pilot_text(p_value text, p_max integer, p_field text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v text := btrim(coalesce(p_value, ''));
begin
  if char_length(v) > p_max then raise exception 'invalid %: too long', p_field using errcode = '22023'; end if;
  return v;
end;
$$;

-- Records what actually happened; it never confirms plan items or approves new progress.
create function private.session_intervention_at(
  p_request_id uuid, p_checkin_id uuid, p_actual_progress text, p_blocked_type text, p_blocked_note text,
  p_redo_result text, p_next_first_action text, p_confirmed_homework text, p_now timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_checkin public.session_checkins%rowtype;
  v_existing public.session_interventions%rowtype;
  v_prev text;
  v_id uuid;
begin
  perform private.require_pilot_admin();
  if not private.session_pilot_enabled() then raise exception 'session pilot disabled' using errcode = '55000'; end if;
  if p_request_id is null then raise exception 'request id required' using errcode = '22023'; end if;
  select * into v_existing from public.session_interventions where request_id = p_request_id;
  if v_existing.id is not null then
    if v_existing.checkin_id is distinct from p_checkin_id then raise exception 'request id already used' using errcode = '22023'; end if;
    return jsonb_build_object('result', 'already_recorded', 'intervention_id', v_existing.id);
  end if;
  select * into v_checkin from public.session_checkins where id = p_checkin_id;
  if v_checkin.id is null then raise exception 'check-in not found' using errcode = '23503'; end if;
  if p_blocked_type is null or p_blocked_type not in ('none', 'condition', 'concept') then
    raise exception 'invalid blocked type' using errcode = '22023'; end if;
  if p_redo_result is null or p_redo_result not in ('success', 'needs_help', 'not_checked') then
    raise exception 'invalid redo result' using errcode = '22023'; end if;

  v_prev := private.session_pilot_write_begin('admin');
  insert into public.session_interventions (
    request_id, checkin_id, student_id, lesson_date, actual_progress, blocked_type, blocked_note,
    redo_result, next_first_action, confirmed_homework, recorded_by, recorded_at
  ) values (
    p_request_id, v_checkin.id, v_checkin.student_id, v_checkin.lesson_date,
    private.pilot_text(p_actual_progress, 200, 'actual progress'), p_blocked_type,
    private.pilot_text(p_blocked_note, 300, 'blocked note'), p_redo_result,
    private.pilot_text(p_next_first_action, 200, 'next first action'),
    private.pilot_text(p_confirmed_homework, 300, 'confirmed homework'), auth.uid(), p_now
  )
  on conflict (request_id) do nothing
  returning id into v_id;
  perform private.session_pilot_write_end(v_prev);
  if v_id is null then
    select * into v_existing from public.session_interventions where request_id = p_request_id;
    if v_existing.checkin_id is distinct from p_checkin_id then raise exception 'request id already used' using errcode = '22023'; end if;
    return jsonb_build_object('result', 'already_recorded', 'intervention_id', v_existing.id);
  end if;
  return jsonb_build_object('result', 'recorded', 'intervention_id', v_id);
end;
$$;

create function public.admin_record_session_intervention(
  p_request_id uuid, p_checkin_id uuid, p_actual_progress text, p_blocked_type text, p_blocked_note text,
  p_redo_result text, p_next_first_action text, p_confirmed_homework text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.require_pilot_admin();
  return private.session_intervention_at(p_request_id, p_checkin_id, p_actual_progress, p_blocked_type, p_blocked_note,
    p_redo_result, p_next_first_action, p_confirmed_homework, now());
end;
$$;

-- not_done homework or a concept question needs the teacher before anything else.
create function private.session_pilot_priority_rank(p_homework_status text, p_first_focus text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case
    when p_homework_status = 'not_done' or p_first_focus = 'concept' then 1
    when p_first_focus = 'stuck_problem' then 2
    when p_first_focus = 'previous_errors' then 3
    else 4 end
$$;

create function public.admin_session_pilot_queue(p_lesson_date date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_day date := coalesce(p_lesson_date, private.kst_date(now()));
begin
  perform private.require_pilot_admin();
  if not private.session_pilot_enabled() then
    return jsonb_build_object('enabled', false, 'lesson_date', v_day, 'items', '[]'::jsonb);
  end if;
  return jsonb_build_object('enabled', true, 'lesson_date', v_day, 'items', coalesce((
    select jsonb_agg(q.item order by q.state_rank, q.priority_rank, q.submitted_at, q.student_name, q.checkin_id)
    from (
      select c.id as checkin_id, c.submitted_at, st.name as student_name,
        private.session_pilot_priority_rank(c.homework_status, c.first_focus) as priority_rank,
        case when co.id is not null then 3 when iv.id is not null then 2 else 1 end as state_rank,
        jsonb_build_object(
          'checkin_id', c.id,
          'student_id', c.student_id,
          'student_name', st.name,
          'grade', st.grade,
          'priority_rank', private.session_pilot_priority_rank(c.homework_status, c.first_focus),
          'priority', case private.session_pilot_priority_rank(c.homework_status, c.first_focus)
            when 1 then 'urgent' when 2 then 'stuck_problem' when 3 then 'previous_errors' else 'can_start' end,
          'state', case when co.id is not null then 'checked_out' when iv.id is not null then 'in_progress' else 'waiting' end,
          'homework_status', c.homework_status,
          'first_focus', c.first_focus,
          'caution', c.caution,
          'plan_response', c.plan_response,
          'plan_revision', c.plan_revision,
          'problem_refs', c.problem_refs,
          'checked_in_at', c.submitted_at,
          'first_task', (
            select i.title from public.daily_learning_plan_items i
            where i.plan_id = c.plan_id and i.teacher_status <> 'confirmed'
            order by i.sort_order limit 1
          ),
          'intervention', case when iv.id is null then null else jsonb_build_object(
            'id', iv.id, 'actual_progress', iv.actual_progress, 'blocked_type', iv.blocked_type,
            'blocked_note', iv.blocked_note, 'redo_result', iv.redo_result,
            'next_first_action', iv.next_first_action, 'confirmed_homework', iv.confirmed_homework,
            'recorded_at', iv.recorded_at) end,
          'checkout', private.session_checkout_json(co)
        ) as item
      from public.session_checkins c
      join public.students st on st.id = c.student_id
      left join lateral (
        select * from public.session_interventions x where x.checkin_id = c.id
        order by x.recorded_at desc, x.id desc limit 1
      ) iv on true
      left join public.session_checkouts co on co.checkin_id = c.id
      where c.lesson_date = v_day
    ) q
  ), '[]'::jsonb));
end;
$$;

-- ── aggregate-only pilot metrics (no ids, names, refs or free text) ─────────
create function public.admin_session_pilot_metrics(p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_checkins integer;
  v_days integer;
  v_eligible integer;
  v_missing integer;
  v_responses integer;
  v_changes integer;
  v_checkouts integer;
  v_dur_median numeric;
  v_dur_avg numeric;
  v_first_median numeric;
  v_first_avg numeric;
begin
  perform private.require_pilot_admin();
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 30 then
    raise exception 'invalid metrics window' using errcode = '22023';
  end if;
  select count(*), count(distinct lesson_date), count(plan_response), count(*) filter (where plan_response = 'request_change'),
         percentile_cont(0.5) within group (order by client_reported_duration_seconds), avg(client_reported_duration_seconds)
    into v_checkins, v_days, v_responses, v_changes, v_dur_median, v_dur_avg
    from public.session_checkins where lesson_date between p_from and p_to;
  select count(*) into v_checkouts from public.session_checkouts where lesson_date between p_from and p_to;
  select percentile_cont(0.5) within group (order by m), avg(m) into v_first_median, v_first_avg
    from (
      select extract(epoch from (min(i.recorded_at) - c.submitted_at)) / 60.0 as m
      from public.session_checkins c join public.session_interventions i on i.checkin_id = c.id
      where c.lesson_date between p_from and p_to
      group by c.id, c.submitted_at
    ) f;
  -- Eligible: students who attended (present/late) a non-cancelled class AND could actually check in,
  -- i.e. exactly the accounts private.student_for_current_user() resolves (linked profile with the
  -- student role, not suspended, PIN already changed, student status active/returning). Keep this
  -- predicate in lockstep with that resolver so ineligible accounts never inflate the denominator.
  select count(*), count(*) filter (where not exists (
           select 1 from public.session_checkins c where c.student_id = e.student_id and c.lesson_date = e.day))
    into v_eligible, v_missing
    from (
      select distinct r.student_id, private.kst_date(cs.starts_at) as day
      from public.attendance_records r
      join public.class_sessions cs on cs.id = r.class_session_id
      join public.students st on st.id = r.student_id
      join public.profiles pr on pr.id = st.account_profile_id
      join public.user_roles ur on ur.user_id = pr.id and ur.role::text = 'student'
      where r.status in ('present', 'late') and cs.status <> 'cancelled'
        and pr.suspended_at is null and pr.must_change_pin = false
        and st.status in ('active', 'returning')
        and private.kst_date(cs.starts_at) between p_from and p_to
    ) e;
  return jsonb_build_object(
    'enabled', private.session_pilot_enabled(),
    'from', p_from,
    'to', p_to,
    'lesson_days', v_days,
    'checkins', v_checkins,
    'eligible_attendance', v_eligible,
    'missing_checkin_rate', case when v_eligible > 0 then round(v_missing::numeric / v_eligible, 3) end,
    'change_request_rate', case when v_responses > 0 then round(v_changes::numeric / v_responses, 3) end,
    -- Tablet-clock telemetry, not server-measured: named so no consumer mistakes it for an authoritative timing.
    'client_reported_checkin_seconds', jsonb_build_object('median', round(v_dur_median::numeric, 1), 'average', round(v_dur_avg, 1)),
    'first_intervention_minutes', jsonb_build_object('median', round(v_first_median::numeric, 1), 'average', round(v_first_avg, 1)),
    'checkout_completion_rate', case when v_checkins > 0 then round(v_checkouts::numeric / v_checkins, 3) end
  );
end;
$$;

-- ── student today view ──────────────────────────────────────────────────────
create function private.student_session_pilot_today_at(p_now timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_student uuid;
  v_day date := private.kst_date(p_now);
  v_plan public.daily_learning_plans%rowtype;
  v_checkin public.session_checkins%rowtype;
  v_checkout public.session_checkouts%rowtype;
begin
  if auth.uid() is null then raise exception 'login required' using errcode = '42501'; end if;
  if not private.session_pilot_enabled() then return jsonb_build_object('enabled', false); end if;
  v_student := private.student_for_current_user();
  if v_student is null then return jsonb_build_object('enabled', true, 'status', 'unlinked'); end if;
  select * into v_plan from public.daily_learning_plans
    where student_id = v_student and plan_date = v_day and status = 'published';
  select * into v_checkin from public.session_checkins where student_id = v_student and lesson_date = v_day;
  select * into v_checkout from public.session_checkouts where student_id = v_student and lesson_date = v_day;
  return jsonb_build_object(
    'enabled', true,
    'status', 'ready',
    'lesson_date', v_day,
    'plan', case when v_plan.id is null then jsonb_build_object('state', 'none')
                 else jsonb_build_object('state', 'ready', 'revision', v_plan.source_revision) end,
    'checkin', private.session_checkin_json(v_checkin),
    'checkout', private.session_checkout_json(v_checkout)
  );
end;
$$;

create function public.student_session_pilot_today()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  return private.student_session_pilot_today_at(now());
end;
$$;

-- ── privileges ──────────────────────────────────────────────────────────────
-- Student RPCs resolve the caller through private.student_for_current_user(); admin RPCs require
-- auth.uid() + public.is_admin(). Nothing is callable by anon or service_role.
do $$
declare
  fn text;
  t text;
begin
  foreach fn in array array[
    'public.student_session_pilot_today()',
    'public.student_submit_session_checkin(uuid, text, text, text, integer, text, text, integer)',
    'public.student_submit_session_checkout(uuid, text, text, text)',
    'public.admin_session_pilot_setting()',
    'public.admin_set_session_pilot_enabled(boolean, integer)',
    'public.admin_session_pilot_queue(date)',
    'public.admin_record_session_intervention(uuid, uuid, text, text, text, text, text, text)',
    'public.admin_session_pilot_metrics(date, date)'
  ] loop
    execute 'revoke all on function ' || fn || ' from public';
    if exists (select 1 from pg_roles where rolname = 'anon') then execute 'revoke all on function ' || fn || ' from anon'; end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute 'revoke all on function ' || fn || ' from service_role'; end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'grant execute on function ' || fn || ' to authenticated'; end if;
  end loop;
  foreach t in array array['session_pilot_settings', 'session_checkins', 'session_checkouts', 'session_interventions'] loop
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute 'revoke all on table public.' || t || ' from service_role'; end if;
  end loop;
  for fn in
    select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private'
  loop
    execute 'revoke all on function ' || fn || ' from public';
    if exists (select 1 from pg_roles where rolname = 'anon') then execute 'revoke all on function ' || fn || ' from anon'; end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'revoke all on function ' || fn || ' from authenticated'; end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute 'revoke all on function ' || fn || ' from service_role'; end if;
  end loop;
end;
$$;
