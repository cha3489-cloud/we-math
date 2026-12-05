-- Phase 1 admissions: inquiry ledger + state machine, 1st/2nd schedule choices with
-- server-calculated remaining seats, and atomic enrollment conversion.
-- Repository-only until the production migration gate is approved. No rows are seeded and no
-- historical rows are touched. Existing functions replaced prospectively (same signatures/grants):
-- public.audit_student_registry_row() (students/guardians audit JSON is minimized from now on),
-- public.admin_update_class_schedule() (locks the schedule row, then its class group),
-- public.admin_create_class_schedule() (locks the class group before overlap check and insert) and
-- public.claim_consultation_intake_submission(uuid) (old-Edge compatible; clears the payload
-- fingerprint when it re-claims). consultation_intake_submissions gains a nullable
-- payload_fingerprint and a fingerprint-bound claim_consultation_intake_submission(uuid, text).
--
--   * public.admission_inquiries: admin-read-only ledger. Every write goes through a
--     SECURITY DEFINER RPC (admin) or service_record_admission_inquiry() (service_role, used by
--     the public consultation-intake Edge Function after its own validation).
--       new → contacted → consult_scheduled → consulted → decision_pending → enrolled
--       any open state → closed; closed → contacted (reopen). enrolled is terminal and only
--       reachable through admin_convert_admission().
--     Idempotency: source_key is unique (web form submission id, or the admin request id) and
--     source_fingerprint is a SHA-256 of the normalized immutable request (source, student, grade,
--     guardian, phone, note, intake). A retry with the same key is idempotent only when the
--     fingerprint matches; any other payload raises 'admission request conflict' (23505 → HTTP 409).
--   * Choices live on the inquiry row (first/second class_schedules). Conversion enrolls the whole
--     class group, so a choice means that group's complete weekly timetable: identical choices, a
--     lone 2nd choice and two choices in the same class group are rejected by the database.
--   * Seats: a student enrolled in a class group attends every active weekly slot of that group,
--     so remaining = least(active slot capacity in the group) − active enrollments in the group.
--     The same private.admission_seats() feeds the admin screen and the conversion check.
--   * admin_convert_admission(): lock order inquiry → chosen class_schedules row → class_groups row
--     (→ course row, shared). Availability (active/effective/group/course) is checked only after
--     those locks, then seats are re-counted and student + guardian + enrollment are created (or
--     an existing student explicitly linked) in one transaction. It returns first_class_on, the
--     first date on/after the enrollment date on which the class group actually meets.
--     A phone match is only ever shown as a candidate; it is never merged automatically.
--   * Audit: admission row changes go to the immutable public.operations_audit through an explicit
--     allowlist (identifiers, source, state, revision, choices, conversion refs, actors, times):
--     no student/guardian name, phone, grade, note or intake text. From this migration on,
--     student_registry_audit keeps only identifiers/status/dates for students and identifiers plus
--     has_name/has_phone flags for guardians. Historical audit rows are not modified.

-- ── ledger ──────────────────────────────────────────────────────────────────
create table public.admission_inquiries (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source in ('web_form', 'manual')),
  source_key uuid not null unique,
  source_fingerprint text not null check (source_fingerprint ~ '^[0-9a-f]{64}$'),
  state text not null default 'new'
    check (state in ('new', 'contacted', 'consult_scheduled', 'consulted', 'decision_pending', 'enrolled', 'closed')),
  revision integer not null default 1 check (revision >= 1),
  student_name text not null check (char_length(btrim(student_name)) between 1 and 80),
  grade text not null default '' check (char_length(grade) <= 40),
  guardian_name text not null default '' check (char_length(guardian_name) <= 80),
  guardian_phone text not null check (guardian_phone ~ '^0[0-9]{8,10}$'),
  intake jsonb not null default '{}'::jsonb check (jsonb_typeof(intake) = 'object' and octet_length(intake::text) <= 8000),
  note text not null default '' check (char_length(note) <= 1000),
  consult_at timestamptz,
  first_choice_schedule_id uuid references public.class_schedules(id) on delete restrict,
  second_choice_schedule_id uuid references public.class_schedules(id) on delete restrict,
  converted_student_id uuid references public.students(id) on delete restrict,
  converted_enrollment_id uuid unique references public.enrollments(id) on delete restrict,
  converted_schedule_id uuid references public.class_schedules(id) on delete restrict,
  converted_at timestamptz,
  converted_by uuid references public.profiles(id) on delete restrict,
  created_by uuid references public.profiles(id) on delete restrict,
  updated_by uuid references public.profiles(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (created_by is not null or source = 'web_form'),
  check (second_choice_schedule_id is null or first_choice_schedule_id is not null),
  check (second_choice_schedule_id is distinct from first_choice_schedule_id or first_choice_schedule_id is null),
  check (state <> 'consult_scheduled' or consult_at is not null),
  check ((state = 'enrolled') = (converted_enrollment_id is not null)),
  check ((state = 'enrolled') = (converted_student_id is not null)),
  check ((state = 'enrolled') = (converted_at is not null))
);
create index admission_inquiries_state_idx on public.admission_inquiries (state, updated_at desc);
create index admission_inquiries_phone_idx on public.admission_inquiries (guardian_phone);

-- SHA-256 over the normalized request. jsonb gives a canonical key order, so the same answers in
-- a different JSON key order are the same request.
create function private.admission_source_fingerprint(
  p_source text, p_student_name text, p_grade text, p_guardian_name text, p_guardian_phone text, p_note text, p_intake jsonb
)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(jsonb_build_object(
    'source', p_source, 'student_name', p_student_name, 'grade', p_grade, 'guardian_name', p_guardian_name,
    'guardian_phone', p_guardian_phone, 'note', p_note, 'intake', coalesce(p_intake, '{}'::jsonb)
  )::text, 'UTF8')), 'hex')
$$;

-- Class group of a schedule (null when unknown).
create function private.schedule_class_group(p_schedule_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$ select class_group_id from public.class_schedules where id = p_schedule_id $$;

create function private.prepare_admission_inquiry()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_service boolean := private.trusted_actor() = 'service' and tg_op = 'INSERT' and new.source = 'web_form';
begin
  if not v_service and (auth.uid() is null or not public.is_admin()) then
    raise exception 'admin required' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' then
    new.created_by := case when v_service then null else auth.uid() end;
    new.created_at := now();
    new.revision := 1;
    new.state := 'new';
    new.source_fingerprint := private.admission_source_fingerprint(
      new.source, new.student_name, new.grade, new.guardian_name, new.guardian_phone, new.note, new.intake);
  else
    if old.state = 'enrolled' then
      raise exception 'enrolled admission is immutable' using errcode = '42501';
    end if;
    if new.source is distinct from old.source or new.source_key is distinct from old.source_key
       or new.created_by is distinct from old.created_by or new.created_at is distinct from old.created_at
       or new.intake is distinct from old.intake or new.source_fingerprint is distinct from old.source_fingerprint then
      raise exception 'admission identity is immutable' using errcode = '42501';
    end if;
    new.revision := old.revision + 1;
  end if;
  -- Conversion enrolls the whole class group, so both choices in one group would be one choice.
  if new.second_choice_schedule_id is not null and new.second_choice_schedule_id <> new.first_choice_schedule_id
     and private.schedule_class_group(new.first_choice_schedule_id) = private.schedule_class_group(new.second_choice_schedule_id) then
    raise exception 'schedule choices in the same class group' using errcode = '22023';
  end if;
  new.updated_by := case when v_service then null else auth.uid() end;
  new.updated_at := now();
  return new;
end;
$$;

-- Explicit allowlist: identifiers, state and times only. Never names, phone, grade, note or intake.
create function private.admission_audit_json(p_row public.admission_inquiries)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_row.id, 'source', p_row.source, 'source_key', p_row.source_key, 'state', p_row.state, 'revision', p_row.revision,
    'consult_at', p_row.consult_at,
    'first_choice_schedule_id', p_row.first_choice_schedule_id, 'second_choice_schedule_id', p_row.second_choice_schedule_id,
    'converted_student_id', p_row.converted_student_id, 'converted_enrollment_id', p_row.converted_enrollment_id,
    'converted_schedule_id', p_row.converted_schedule_id, 'converted_at', p_row.converted_at, 'converted_by', p_row.converted_by,
    'created_by', p_row.created_by, 'updated_by', p_row.updated_by, 'created_at', p_row.created_at, 'updated_at', p_row.updated_at
  )
$$;

create function private.audit_admission_row()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text := private.actor_kind();
begin
  insert into public.operations_audit (entity, entity_id, action, before_data, after_data, actor_id, actor_kind, device_id, occurred_at)
  values (
    tg_table_name, new.id, tg_op,
    case when tg_op = 'UPDATE' then private.admission_audit_json(old) else null end,
    private.admission_audit_json(new),
    case when v_kind = 'admin' then auth.uid() else null end,
    v_kind, null, now()
  );
  return new;
end;
$$;

create trigger prepare_admission_inquiries before insert or update on public.admission_inquiries
  for each row execute function private.prepare_admission_inquiry();
create trigger audit_admission_inquiries after insert or update on public.admission_inquiries
  for each row execute function private.audit_admission_row();

alter table public.admission_inquiries enable row level security;
create policy "admins read admission inquiries" on public.admission_inquiries
  for select to authenticated using (public.is_admin());
revoke all on table public.admission_inquiries from public, anon, authenticated;
grant select on table public.admission_inquiries to authenticated;

-- ── shared helpers ──────────────────────────────────────────────────────────
create function private.kst_today()
returns date
language sql
stable
set search_path = ''
as $$ select (now() at time zone 'Asia/Seoul')::date $$;

-- An active weekly slot of an active class group/course that has not ended (KST).
create function private.admission_schedule_choosable(p_schedule_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.class_schedules sc
    join public.class_groups g on g.id = sc.class_group_id
    join public.courses c on c.id = g.course_id
    where sc.id = p_schedule_id and sc.active and g.is_active and c.is_active
      and (sc.effective_to is null or sc.effective_to >= private.kst_today())
  )
$$;

create function private.admission_seats(p_schedule_id uuid)
returns table (capacity integer, enrolled integer, remaining integer)
language sql
stable
security definer
set search_path = ''
as $$
  with target as (select class_group_id from public.class_schedules where id = p_schedule_id),
  cap as (
    select min(sc.capacity)::integer as capacity
    from public.class_schedules sc join target t on t.class_group_id = sc.class_group_id
    where sc.active and (sc.effective_to is null or sc.effective_to >= private.kst_today())
  ),
  used as (
    select count(*)::integer as enrolled
    from public.enrollments e join target t on t.class_group_id = e.class_group_id
    where e.status = 'active'
  )
  select cap.capacity, used.enrolled, greatest(coalesce(cap.capacity, 0) - used.enrolled, 0)
  from cap, used
$$;

create function private.admission_schedule_json(p_schedule_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'schedule_id', sc.id,
    'class_group_id', g.id,
    'class_group_name', g.name,
    'course_id', c.id,
    'course_name', c.name,
    'iso_weekday', sc.iso_weekday,
    'local_start_time', left(sc.local_start_time::text, 5),
    'duration_minutes', sc.duration_minutes,
    'capacity', s.capacity,
    'enrolled', s.enrolled,
    'remaining', s.remaining,
    'available', private.admission_schedule_choosable(sc.id),
    -- A choice enrolls the whole class group: every active weekly slot it meets in.
    'group_slots', coalesce((
      select jsonb_agg(jsonb_build_object(
        'schedule_id', gs.id, 'iso_weekday', gs.iso_weekday, 'local_start_time', left(gs.local_start_time::text, 5),
        'effective_from', gs.effective_from, 'effective_to', gs.effective_to
      ) order by gs.iso_weekday, gs.local_start_time, gs.id)
      from public.class_schedules gs
      where gs.class_group_id = g.id and gs.active and (gs.effective_to is null or gs.effective_to >= private.kst_today())
    ), '[]'::jsonb)
  )
  from public.class_schedules sc
  join public.class_groups g on g.id = sc.class_group_id
  join public.courses c on c.id = g.course_id
  cross join lateral private.admission_seats(sc.id) s
  where sc.id = p_schedule_id
$$;

-- First date on/after p_on on which the class group actually meets (any active slot in range).
create function private.admission_first_class_on(p_class_group_id uuid, p_on date)
returns date
language sql
stable
security definer
set search_path = ''
as $$
  select min(d)::date
  from public.class_schedules sc
  cross join lateral (
    select greatest(p_on, sc.effective_from)
      + ((sc.iso_weekday - extract(isodow from greatest(p_on, sc.effective_from))::integer + 7) % 7) as d
  ) first_meeting
  where sc.class_group_id = p_class_group_id and sc.active
    and (sc.effective_to is null or first_meeting.d <= sc.effective_to)
$$;

create function private.normalized_admission_phone(p_phone text)
returns text
language sql
immutable
set search_path = ''
as $$ select regexp_replace(coalesce(p_phone, ''), '[ -]', '', 'g') $$;

-- ── admin RPCs ──────────────────────────────────────────────────────────────
create function public.admin_create_admission_inquiry(
  p_request_id uuid,
  p_student_name text,
  p_grade text,
  p_guardian_name text,
  p_guardian_phone text,
  p_note text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_name text := btrim(coalesce(p_student_name, ''));
  v_phone text := private.normalized_admission_phone(p_guardian_phone);
  v_existing public.admission_inquiries;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode = '42501'; end if;
  if p_request_id is null or char_length(v_name) not between 1 and 80
     or char_length(btrim(coalesce(p_grade, ''))) > 40 or char_length(btrim(coalesce(p_guardian_name, ''))) > 80
     or v_phone !~ '^0[0-9]{8,10}$' or char_length(btrim(coalesce(p_note, ''))) > 1000 then
    raise exception 'invalid admission inquiry' using errcode = '22023';
  end if;
  insert into public.admission_inquiries (source, source_key, student_name, grade, guardian_name, guardian_phone, note)
  values ('manual', p_request_id, v_name, btrim(coalesce(p_grade, '')), btrim(coalesce(p_guardian_name, '')), v_phone, btrim(coalesce(p_note, '')))
  on conflict (source_key) do nothing
  returning id into v_id;
  if v_id is null then
    -- A retry is idempotent only for the exact same normalized request.
    select * into v_existing from public.admission_inquiries where source_key = p_request_id;
    if not found or v_existing.source_fingerprint is distinct from private.admission_source_fingerprint(
      'manual', v_name, btrim(coalesce(p_grade, '')), btrim(coalesce(p_guardian_name, '')), v_phone, btrim(coalesce(p_note, '')), '{}'::jsonb
    ) then
      raise exception 'admission request conflict' using errcode = '23505';
    end if;
    v_id := v_existing.id;
  end if;
  return v_id;
end;
$$;

create function public.admin_transition_admission(
  p_inquiry_id uuid,
  p_expected_revision integer,
  p_to_state text,
  p_consult_at timestamptz,
  p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.admission_inquiries;
  v_allowed text[];
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode = '42501'; end if;
  select * into v_row from public.admission_inquiries where id = p_inquiry_id for update;
  if not found or v_row.revision is distinct from p_expected_revision then
    raise exception 'admission state changed' using errcode = '40001';
  end if;
  v_allowed := case v_row.state
    when 'new' then array['contacted', 'consult_scheduled', 'closed']
    when 'contacted' then array['consult_scheduled', 'closed']
    when 'consult_scheduled' then array['consulted', 'contacted', 'closed']
    when 'consulted' then array['decision_pending', 'closed']
    when 'decision_pending' then array['closed']
    when 'closed' then array['contacted']
    else array[]::text[]
  end;
  if p_to_state is null or not (p_to_state = any (v_allowed)) then
    raise exception 'invalid admission transition' using errcode = '22023';
  end if;
  if p_to_state = 'consult_scheduled' and p_consult_at is null then
    raise exception 'consult time required' using errcode = '22023';
  end if;
  if p_note is not null and char_length(btrim(p_note)) > 1000 then
    raise exception 'invalid admission inquiry' using errcode = '22023';
  end if;
  update public.admission_inquiries set
    state = p_to_state,
    consult_at = case
      when p_to_state = 'consult_scheduled' then p_consult_at
      when p_to_state = 'contacted' then null
      else consult_at
    end,
    note = coalesce(btrim(p_note), note)
  where id = p_inquiry_id
  returning * into v_row;
  return jsonb_build_object('id', v_row.id, 'state', v_row.state, 'revision', v_row.revision);
end;
$$;

create function public.admin_set_admission_choices(
  p_inquiry_id uuid,
  p_expected_revision integer,
  p_first_schedule_id uuid,
  p_second_schedule_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.admission_inquiries;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode = '42501'; end if;
  if p_second_schedule_id is not null and p_first_schedule_id is null then
    raise exception 'second choice requires first choice' using errcode = '22023';
  end if;
  if p_first_schedule_id is not null and p_first_schedule_id = p_second_schedule_id then
    raise exception 'identical schedule choices' using errcode = '22023';
  end if;
  select * into v_row from public.admission_inquiries where id = p_inquiry_id for update;
  if not found or v_row.revision is distinct from p_expected_revision then
    raise exception 'admission state changed' using errcode = '40001';
  end if;
  if v_row.state in ('enrolled', 'closed') then
    raise exception 'admission not editable' using errcode = '22023';
  end if;
  if (p_first_schedule_id is not null and not private.admission_schedule_choosable(p_first_schedule_id))
     or (p_second_schedule_id is not null and not private.admission_schedule_choosable(p_second_schedule_id)) then
    raise exception 'schedule not available' using errcode = '22023';
  end if;
  update public.admission_inquiries
  set first_choice_schedule_id = p_first_schedule_id, second_choice_schedule_id = p_second_schedule_id
  where id = p_inquiry_id
  returning * into v_row;
  return jsonb_build_object('id', v_row.id, 'state', v_row.state, 'revision', v_row.revision);
end;
$$;

create function public.admin_convert_admission(
  p_inquiry_id uuid,
  p_expected_revision integer,
  p_priority integer,
  p_existing_student_id uuid,
  p_enrolled_on date
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.admission_inquiries;
  v_schedule uuid;
  v_slot public.class_schedules;
  v_group public.class_groups;
  v_course_active boolean;
  v_remaining integer;
  v_student uuid;
  v_enrollment uuid;
  v_on date := coalesce(p_enrolled_on, private.kst_today());
  v_first_class date;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode = '42501'; end if;
  select * into v_row from public.admission_inquiries where id = p_inquiry_id for update;
  if not found then raise exception 'admission state changed' using errcode = '40001'; end if;
  -- A retried confirmation of a committed conversion returns the same rows.
  if v_row.state = 'enrolled' then
    return jsonb_build_object('result', 'already_converted', 'student_id', v_row.converted_student_id, 'enrollment_id', v_row.converted_enrollment_id);
  end if;
  if v_row.revision is distinct from p_expected_revision then
    raise exception 'admission state changed' using errcode = '40001';
  end if;
  if v_row.state not in ('consulted', 'decision_pending') then
    raise exception 'admission not ready for enrollment' using errcode = '22023';
  end if;
  v_schedule := case p_priority when 1 then v_row.first_choice_schedule_id when 2 then v_row.second_choice_schedule_id end;
  if v_schedule is null then raise exception 'schedule choice required' using errcode = '22023'; end if;

  -- Lock order: inquiry → chosen schedule → class group (→ course, shared). Schedule updates take
  -- the same schedule → class group order; deactivation locks the schedule row. Availability is
  -- checked only on the locked rows, so it cannot change before the enrollment commits.
  select * into v_slot from public.class_schedules sc where sc.id = v_schedule for update;
  if found then
    select * into v_group from public.class_groups g where g.id = v_slot.class_group_id for update;
    select c.is_active into v_course_active from public.courses c where c.id = v_group.course_id for share;
  end if;
  if v_slot.id is null or v_group.id is null or not v_slot.active or not v_group.is_active or not coalesce(v_course_active, false)
     or (v_slot.effective_to is not null and v_slot.effective_to < private.kst_today()) then
    raise exception 'schedule not available' using errcode = '22023';
  end if;
  v_first_class := private.admission_first_class_on(v_group.id, v_on);
  if v_first_class is null then
    raise exception 'no class on or after enrollment date' using errcode = '22023';
  end if;
  -- Seats are counted only while the class group is locked.
  select s.remaining into v_remaining from private.admission_seats(v_schedule) s;
  if coalesce(v_remaining, 0) < 1 then
    raise exception 'no seats remaining' using errcode = 'P0001';
  end if;

  if p_existing_student_id is not null then
    select st.id into v_student from public.students st where st.id = p_existing_student_id for update;
    if v_student is null then raise exception 'student not found' using errcode = '22023'; end if;
    if exists (select 1 from public.enrollments e where e.student_id = v_student and e.course_id = v_group.course_id and e.status = 'active') then
      raise exception 'student already actively enrolled in this course' using errcode = '23505';
    end if;
  else
    insert into public.students (name, grade, status, registered_on)
    values (v_row.student_name, v_row.grade, 'active', v_on)
    returning id into v_student;
    insert into public.guardians (student_id, name, phone, is_primary)
    values (v_student, v_row.guardian_name, v_row.guardian_phone, true);
  end if;

  insert into public.enrollments (student_id, course_id, class_group_id, status, enrolled_on)
  values (v_student, v_group.course_id, v_group.id, 'active', v_on)
  returning id into v_enrollment;

  update public.admission_inquiries set
    state = 'enrolled',
    converted_student_id = v_student,
    converted_enrollment_id = v_enrollment,
    converted_schedule_id = v_schedule,
    converted_at = now(),
    converted_by = auth.uid()
  where id = p_inquiry_id;

  return jsonb_build_object('result', 'converted', 'student_id', v_student, 'enrollment_id', v_enrollment, 'first_class_on', v_first_class);
end;
$$;

-- Counts cover the whole eligible set (every open inquiry, plus enrolled/closed ones updated in the
-- last 30 days) for the tiles. total/items/has_more describe only the requested filter, filtered and
-- paged on the server: p_state null/'' = open states, otherwise exactly that state. Pages are
-- bounded (limit 1..100, offset 0..1,000,000) and ordered newest first, so every eligible inquiry,
-- however old, is reachable without loading all PII into the browser.
create function public.admin_admissions_board(
  p_state text default null,
  p_offset integer default 0,
  p_limit integer default 50
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_state text := nullif(btrim(coalesce(p_state, '')), '');
  v_open constant text[] := array['new', 'contacted', 'consult_scheduled', 'consulted', 'decision_pending'];
  v_all constant text[] := array['new', 'contacted', 'consult_scheduled', 'consulted', 'decision_pending', 'enrolled', 'closed'];
  v_total integer;
  v_items jsonb;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode = '42501'; end if;
  if p_offset is null or p_offset < 0 or p_offset > 1000000 or p_limit is null or p_limit < 1 or p_limit > 100
     or (v_state is not null and not (v_state = any (v_all))) then
    raise exception 'invalid admissions board page' using errcode = '22023';
  end if;
  select count(*)::integer into v_total
  from public.admission_inquiries a
  where (a.state not in ('enrolled', 'closed') or a.updated_at >= now() - interval '30 days')
    and (case when v_state is null then a.state = any (v_open) else a.state = v_state end);
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id,
      'state', r.state,
      'revision', r.revision,
      'source', r.source,
      'student_name', r.student_name,
      'grade', r.grade,
      'phone_last4', right(r.guardian_phone, 4),
      'consult_at', r.consult_at,
      'first_choice', private.admission_schedule_json(r.first_choice_schedule_id),
      'second_choice', private.admission_schedule_json(r.second_choice_schedule_id),
      'created_at', r.created_at,
      'updated_at', r.updated_at
    ) order by r.updated_at desc, r.id), '[]'::jsonb) into v_items
  from (
    select a.* from public.admission_inquiries a
    where (a.state not in ('enrolled', 'closed') or a.updated_at >= now() - interval '30 days')
      and (case when v_state is null then a.state = any (v_open) else a.state = v_state end)
    order by a.updated_at desc, a.id
    offset p_offset limit p_limit
  ) r;
  return jsonb_build_object(
    'counts', (
      select jsonb_object_agg(s.state, coalesce(c.n, 0))
      from unnest(v_all) as s(state)
      left join (
        select a.state, count(*)::integer as n from public.admission_inquiries a
        where a.state not in ('enrolled', 'closed') or a.updated_at >= now() - interval '30 days'
        group by a.state
      ) c on c.state = s.state
    ),
    'state', v_state,
    'total', v_total,
    'offset', p_offset,
    'limit', p_limit,
    'has_more', p_offset + jsonb_array_length(v_items) < v_total,
    'items', v_items
  );
end;
$$;

create function public.admin_admission_detail(p_inquiry_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_row public.admission_inquiries;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode = '42501'; end if;
  select * into v_row from public.admission_inquiries where id = p_inquiry_id;
  if not found then raise exception 'admission not found' using errcode = '22023'; end if;
  return jsonb_build_object(
    'inquiry', to_jsonb(v_row),
    'choices', coalesce((
      select jsonb_agg(jsonb_build_object('priority', c.priority) || private.admission_schedule_json(c.schedule_id) order by c.priority)
      from (values (1, v_row.first_choice_schedule_id), (2, v_row.second_choice_schedule_id)) as c(priority, schedule_id)
      where c.schedule_id is not null
    ), '[]'::jsonb),
    'options', coalesce((
      select jsonb_agg(private.admission_schedule_json(sc.id) order by c.name, g.name, sc.iso_weekday, sc.local_start_time, sc.id)
      from public.class_schedules sc
      join public.class_groups g on g.id = sc.class_group_id
      join public.courses c on c.id = g.course_id
      where private.admission_schedule_choosable(sc.id)
    ), '[]'::jsonb),
    'phone_matches', coalesce((
      select jsonb_agg(jsonb_build_object('student_id', st.id, 'name', st.name, 'grade', st.grade, 'status', st.status) order by st.name, st.id)
      from public.students st
      where exists (
        select 1 from public.guardians gu
        where gu.student_id = st.id and private.normalized_admission_phone(gu.phone) = v_row.guardian_phone
      )
    ), '[]'::jsonb),
    'history', coalesce((
      select jsonb_agg(jsonb_build_object(
        'action', au.action,
        'from_state', au.before_data->>'state',
        'to_state', au.after_data->>'state',
        'actor_kind', au.actor_kind,
        'actor_name', p.name,
        'occurred_at', au.occurred_at
      ) order by au.id)
      from public.operations_audit au left join public.profiles p on p.id = au.actor_id
      where au.entity = 'admission_inquiries' and au.entity_id = v_row.id
    ), '[]'::jsonb)
  );
end;
$$;

-- ── service recorder (public consultation-intake Edge Function) ─────────────
create function public.service_record_admission_inquiry(
  p_submission_id uuid,
  p_student_name text,
  p_grade text,
  p_guardian_phone text,
  p_intake jsonb
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := btrim(coalesce(p_student_name, ''));
  v_inserted integer;
  v_fingerprint text;
begin
  if p_submission_id is null or char_length(v_name) not between 1 and 80
     or char_length(btrim(coalesce(p_grade, ''))) > 40
     or coalesce(p_guardian_phone, '') !~ '^01[016789][0-9]{7,8}$'
     or p_intake is null or jsonb_typeof(p_intake) <> 'object' or octet_length(p_intake::text) > 8000 then
    raise exception 'invalid admission inquiry' using errcode = '22023';
  end if;
  perform private.begin_trusted('service');
  insert into public.admission_inquiries (source, source_key, student_name, grade, guardian_phone, intake)
  values ('web_form', p_submission_id, v_name, btrim(coalesce(p_grade, '')), p_guardian_phone, p_intake)
  on conflict (source_key) do nothing;
  get diagnostics v_inserted = row_count;
  perform private.end_trusted();
  if v_inserted = 1 then return 'recorded'; end if;
  -- Same submission id: a duplicate only when the normalized payload is identical; otherwise a
  -- deterministic conflict (23505 → HTTP 409), never a silent mismatch.
  select source_fingerprint into v_fingerprint from public.admission_inquiries where source_key = p_submission_id;
  if v_fingerprint is distinct from private.admission_source_fingerprint(
    'web_form', v_name, btrim(coalesce(p_grade, '')), '', p_guardian_phone, '', p_intake
  ) then
    raise exception 'admission request conflict' using errcode = '23505';
  end if;
  return 'duplicate';
end;
$$;

-- ── consultation intake: claim bound to the validated payload ───────────────
-- The public Edge Function claims a submission id together with a SHA-256 fingerprint of the
-- normalized validated payload BEFORE it records the admissions ledger row or writes Notion.
--   * new id → 'claimed' and the id is bound to that fingerprint;
--   * same id + same fingerprint → the existing claimed/pending/reconcile/completed semantics;
--   * same id + different fingerprint → 'conflict' (HTTP 409, the browser drops the id);
--   * rows written by the old one-argument claim have no fingerprint (legacy-unverifiable): the
--     content the id was used for is unknown, so they are a 'conflict', never a success.
-- The one-argument claim stays for an old Edge Function still running; when it re-claims a failed
-- row it now clears the fingerprint, because the content it sends is invisible to the database.
alter table public.consultation_intake_submissions
  add column if not exists payload_fingerprint text
  check (payload_fingerprint is null or payload_fingerprint ~ '^[0-9a-f]{64}$');

create function public.claim_consultation_intake_submission(p_submission_id uuid, p_payload_fingerprint text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inserted integer;
  v_row public.consultation_intake_submissions;
begin
  if p_submission_id is null or coalesce(p_payload_fingerprint, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'submission id and payload fingerprint are required' using errcode = '22023';
  end if;

  delete from public.consultation_intake_submissions
  where (status = 'failed' and updated_at < now() - interval '7 days')
     or (status = 'completed' and completed_at < now() - interval '1 year')
     or (status = 'pending' and updated_at < now() - interval '1 year');

  insert into public.consultation_intake_submissions (submission_id, status, payload_fingerprint)
  values (p_submission_id, 'pending', p_payload_fingerprint)
  on conflict (submission_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 1 then
    return 'claimed';
  end if;

  select * into v_row from public.consultation_intake_submissions
  where submission_id = p_submission_id
  for update;
  if not found then
    return 'pending';
  end if;
  if v_row.payload_fingerprint is null or v_row.payload_fingerprint <> p_payload_fingerprint then
    return 'conflict';
  end if;

  if v_row.status = 'completed' then
    return 'completed';
  elsif v_row.status = 'failed' then
    update public.consultation_intake_submissions
    set status = 'pending', updated_at = now(), completed_at = null, notion_page_id = null
    where submission_id = p_submission_id;
    return 'claimed';
  elsif v_row.status = 'pending' and v_row.updated_at < now() - interval '2 minutes' then
    update public.consultation_intake_submissions
    set updated_at = now()
    where submission_id = p_submission_id;
    return 'reconcile';
  end if;
  return 'pending';
end;
$$;

-- Old Edge compatibility: same signature, grants and results as 20260804045106; a failed row it
-- re-claims loses its fingerprint (unknown content → legacy-unverifiable for the bound claim).
create or replace function public.claim_consultation_intake_submission(p_submission_id uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  inserted_count integer;
  current_status text;
  current_updated_at timestamptz;
begin
  if p_submission_id is null then
    raise exception 'submission id is required';
  end if;

  delete from public.consultation_intake_submissions
  where (status = 'failed' and updated_at < now() - interval '7 days')
     or (status = 'completed' and completed_at < now() - interval '1 year')
     or (status = 'pending' and updated_at < now() - interval '1 year');

  insert into public.consultation_intake_submissions (submission_id, status)
  values (p_submission_id, 'pending')
  on conflict (submission_id) do nothing;
  get diagnostics inserted_count = row_count;

  if inserted_count = 1 then
    return 'claimed';
  end if;

  select status, updated_at into current_status, current_updated_at
  from public.consultation_intake_submissions
  where submission_id = p_submission_id
  for update;

  if current_status = 'completed' then
    return 'completed';
  elsif current_status = 'failed' then
    update public.consultation_intake_submissions
    set status = 'pending', updated_at = now(), completed_at = null, notion_page_id = null, payload_fingerprint = null
    where submission_id = p_submission_id;
    return 'claimed';
  elsif current_status = 'pending' and current_updated_at < now() - interval '2 minutes' then
    update public.consultation_intake_submissions
    set updated_at = now()
    where submission_id = p_submission_id;
    return 'reconcile';
  end if;

  return 'pending';
end;
$$;

revoke all on function public.claim_consultation_intake_submission(uuid, text) from public, anon, authenticated;
revoke all on function public.claim_consultation_intake_submission(uuid) from public, anon, authenticated;
grant execute on function public.claim_consultation_intake_submission(uuid, text) to service_role;
grant execute on function public.claim_consultation_intake_submission(uuid) to service_role;

-- ── prospective replacements of existing functions ──────────────────────────
-- Same body as 20261115050000 except the schedule row and then its class group are locked before
-- the overlap check and the update, so schedule edits and admin_convert_admission share one lock
-- order (class_schedules → class_groups) and a capacity change cannot interleave with the
-- conversion seat count.
create or replace function public.admin_update_class_schedule(
  p_schedule_id uuid,
  p_expected_revision integer,
  p_iso_weekday integer,
  p_local_start_time text,
  p_duration_minutes integer,
  p_capacity integer,
  p_late_after_minutes integer,
  p_missing_after_minutes integer,
  p_effective_from date,
  p_effective_to date
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_time time;
  v_group uuid;
  v_revision integer;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode = '42501'; end if;
  v_time := private.validated_schedule_time(p_iso_weekday, p_local_start_time, p_duration_minutes, p_capacity,
    p_late_after_minutes, p_missing_after_minutes, p_effective_from, p_effective_to);
  -- Lock order: existing schedule row → its class group, then overlap/capacity checks and the update.
  select class_group_id into v_group from public.class_schedules where id = p_schedule_id for update;
  if v_group is null then raise exception 'class schedule state changed' using errcode = '40001'; end if;
  perform 1 from public.class_groups g where g.id = v_group for update;
  perform private.assert_no_schedule_overlap(v_group, p_iso_weekday, v_time, p_duration_minutes, p_effective_from, p_effective_to, p_schedule_id);
  update public.class_schedules set
    iso_weekday = p_iso_weekday, local_start_time = v_time, duration_minutes = p_duration_minutes,
    capacity = p_capacity, late_after_minutes = p_late_after_minutes, missing_after_minutes = p_missing_after_minutes,
    effective_from = p_effective_from, effective_to = p_effective_to
  where id = p_schedule_id and active and revision = p_expected_revision
  returning revision into v_revision;
  if v_revision is null then raise exception 'class schedule state changed' using errcode = '40001'; end if;
  perform private.sync_future_schedule_sessions(p_schedule_id, now());
  return v_revision;
end;
$$;

-- Same body as 20261115050000 except the class group row is locked before the overlap check and the
-- insert: a new (possibly smaller) slot cannot be added to a group while a conversion that already
-- holds the group lock is counting its seats. Lock order: class_groups only.
create or replace function public.admin_create_class_schedule(
  p_class_group_id uuid,
  p_iso_weekday integer,
  p_local_start_time text,
  p_duration_minutes integer,
  p_capacity integer,
  p_late_after_minutes integer,
  p_missing_after_minutes integer,
  p_effective_from date,
  p_effective_to date
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_time time;
  v_id uuid;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode = '42501'; end if;
  v_time := private.validated_schedule_time(p_iso_weekday, p_local_start_time, p_duration_minutes, p_capacity,
    p_late_after_minutes, p_missing_after_minutes, p_effective_from, p_effective_to);
  perform 1 from public.class_groups g where g.id = p_class_group_id for update;
  perform private.assert_no_schedule_overlap(p_class_group_id, p_iso_weekday, v_time, p_duration_minutes, p_effective_from, p_effective_to, null);
  insert into public.class_schedules (
    class_group_id, iso_weekday, local_start_time, duration_minutes, capacity,
    late_after_minutes, missing_after_minutes, effective_from, effective_to, created_by, updated_by
  ) values (
    p_class_group_id, p_iso_weekday, v_time, p_duration_minutes, p_capacity,
    p_late_after_minutes, p_missing_after_minutes, p_effective_from, p_effective_to, auth.uid(), auth.uid()
  )
  returning id into v_id;
  return v_id;
end;
$$;

-- Registry audit minimization (prospective; historical rows are untouched): students keep only
-- identifiers/status/dates, guardians only identifiers and presence flags. Other registry tables
-- (courses, class groups, enrollments) hold no personal data and keep their full row.
create or replace function public.audit_student_registry_row()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old jsonb := case when tg_op = 'UPDATE' then to_jsonb(old) else null end;
  v_new jsonb := to_jsonb(new);
begin
  if tg_table_name = 'students' then
    v_old := case when v_old is null then null else jsonb_build_object(
      'id', v_old->'id', 'status', v_old->'status', 'is_test_data', v_old->'is_test_data', 'account_profile_id', v_old->'account_profile_id',
      'registered_on', v_old->'registered_on', 'created_by', v_old->'created_by', 'updated_by', v_old->'updated_by',
      'created_at', v_old->'created_at', 'updated_at', v_old->'updated_at') end;
    v_new := jsonb_build_object(
      'id', v_new->'id', 'status', v_new->'status', 'is_test_data', v_new->'is_test_data', 'account_profile_id', v_new->'account_profile_id',
      'registered_on', v_new->'registered_on', 'created_by', v_new->'created_by', 'updated_by', v_new->'updated_by',
      'created_at', v_new->'created_at', 'updated_at', v_new->'updated_at');
  elsif tg_table_name = 'guardians' then
    v_old := case when v_old is null then null else jsonb_build_object(
      'id', v_old->'id', 'student_id', v_old->'student_id', 'is_primary', v_old->'is_primary',
      'has_name', coalesce(v_old->>'name', '') <> '', 'has_phone', coalesce(v_old->>'phone', '') <> '',
      'created_by', v_old->'created_by', 'updated_by', v_old->'updated_by', 'created_at', v_old->'created_at', 'updated_at', v_old->'updated_at') end;
    v_new := jsonb_build_object(
      'id', v_new->'id', 'student_id', v_new->'student_id', 'is_primary', v_new->'is_primary',
      'has_name', coalesce(v_new->>'name', '') <> '', 'has_phone', coalesce(v_new->>'phone', '') <> '',
      'created_by', v_new->'created_by', 'updated_by', v_new->'updated_by', 'created_at', v_new->'created_at', 'updated_at', v_new->'updated_at');
  end if;
  insert into public.student_registry_audit (record_table, record_id, action, before_data, after_data, actor_id)
  values (tg_table_name, new.id, tg_op, v_old, v_new, auth.uid());
  return new;
end;
$$;
revoke all on function public.audit_student_registry_row() from public, anon, authenticated, service_role;
revoke all on function public.admin_update_class_schedule(uuid, integer, integer, text, integer, integer, integer, integer, date, date) from public, anon, service_role;
grant execute on function public.admin_update_class_schedule(uuid, integer, integer, text, integer, integer, integer, integer, date, date) to authenticated;
revoke all on function public.admin_create_class_schedule(uuid, integer, text, integer, integer, integer, integer, date, date) from public, anon, service_role;
grant execute on function public.admin_create_class_schedule(uuid, integer, text, integer, integer, integer, integer, date, date) to authenticated;

-- ── execution boundary ──────────────────────────────────────────────────────
revoke all on function private.prepare_admission_inquiry() from public;
revoke all on function private.audit_admission_row() from public;
revoke all on function private.kst_today() from public;
revoke all on function private.admission_schedule_choosable(uuid) from public;
revoke all on function private.admission_seats(uuid) from public;
revoke all on function private.admission_schedule_json(uuid) from public;
revoke all on function private.normalized_admission_phone(text) from public;
revoke all on function private.admission_source_fingerprint(text, text, text, text, text, text, jsonb) from public;
revoke all on function private.schedule_class_group(uuid) from public;
revoke all on function private.admission_audit_json(public.admission_inquiries) from public;
revoke all on function private.admission_first_class_on(uuid, date) from public;

revoke all on function public.admin_create_admission_inquiry(uuid, text, text, text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.admin_transition_admission(uuid, integer, text, timestamptz, text) from public, anon, authenticated, service_role;
revoke all on function public.admin_set_admission_choices(uuid, integer, uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.admin_convert_admission(uuid, integer, integer, uuid, date) from public, anon, authenticated, service_role;
revoke all on function public.admin_admissions_board(text, integer, integer) from public, anon, authenticated, service_role;
revoke all on function public.admin_admission_detail(uuid) from public, anon, authenticated, service_role;
revoke all on function public.service_record_admission_inquiry(uuid, text, text, text, jsonb) from public, anon, authenticated, service_role;

grant execute on function public.admin_create_admission_inquiry(uuid, text, text, text, text, text) to authenticated;
grant execute on function public.admin_transition_admission(uuid, integer, text, timestamptz, text) to authenticated;
grant execute on function public.admin_set_admission_choices(uuid, integer, uuid, uuid) to authenticated;
grant execute on function public.admin_convert_admission(uuid, integer, integer, uuid, date) to authenticated;
grant execute on function public.admin_admissions_board(text, integer, integer) to authenticated;
grant execute on function public.admin_admission_detail(uuid) to authenticated;
grant execute on function public.service_record_admission_inquiry(uuid, text, text, text, jsonb) to service_role;
