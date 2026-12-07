-- Individual academies create attendance expectations per student, not per named class.
-- Legacy group sessions remain supported for recurring schedules and historical rows.

alter table public.class_sessions
  add column individual_student_id uuid references public.students(id) on delete restrict,
  alter column class_group_id drop not null;

alter table public.class_sessions
  add constraint class_sessions_exactly_one_owner_check
  check (num_nonnulls(class_group_id, individual_student_id) = 1);

create index class_sessions_individual_student_idx
  on public.class_sessions (individual_student_id, starts_at)
  where individual_student_id is not null;

-- One canonical capacity source now includes dated individual sessions. Recurring sessions are
-- still represented by enrollment + class schedule, so generated runtime rows are not double-counted.
create or replace function private.schedule_occupancy_sources()
returns table(source_key text, occupancy_status text, mix_label text, weekday smallint, start_time time, end_time time,
  effective_from date, effective_to date)
language sql stable security definer set search_path='' as $$
  select 'assignment:'||a.id::text, a.status,
    concat_ws(' · ',nullif(btrim(i.grade),''),a.course_title,a.unit_title),
    slot.weekday, slot.start_time, slot.end_time, '-infinity'::date, 'infinity'::date
  from public.schedule_assignments a
  join public.schedule_assignment_slots slot on slot.assignment_id=a.id
  join public.admission_inquiries i on i.id=a.inquiry_id
  where a.status in ('consulting','trial','confirmed')
    and i.converted_student_id is null
  union all
  select 'enrollment:'||e.id::text, 'confirmed',
    concat_ws(' · ',nullif(btrim(st.grade),''),c.name,g.name),
    cs.iso_weekday, cs.local_start_time,
    (cs.local_start_time + make_interval(mins=>cs.duration_minutes))::time,
    cs.effective_from,coalesce(cs.effective_to,'infinity'::date)
  from public.enrollments e
  join public.students st on st.id=e.student_id
  join public.courses c on c.id=e.course_id and c.is_active
  join public.class_groups g on g.id=e.class_group_id and g.is_active
  join public.class_schedules cs on cs.class_group_id=g.id and cs.active
  where e.status='active' and (cs.effective_to is null or cs.effective_to>=private.kst_today())
  union all
  select 'individual-session:'||s.id::text, 'confirmed',
    concat_ws(' · ',nullif(btrim(st.grade),''),'개별수업'),
    extract(isodow from s.starts_at at time zone 'Asia/Seoul')::smallint,
    (s.starts_at at time zone 'Asia/Seoul')::time,
    (s.ends_at at time zone 'Asia/Seoul')::time,
    (s.starts_at at time zone 'Asia/Seoul')::date,
    (s.starts_at at time zone 'Asia/Seoul')::date
  from public.class_sessions s
  join public.students st on st.id=s.individual_student_id
  where s.individual_student_id is not null and s.status='scheduled'
$$;

create function private.individual_recurring_overlap_exists()
returns boolean
language sql stable security definer set search_path='' as $$
  select exists(
    select 1
    from public.class_sessions s
    join public.enrollments e on e.student_id=s.individual_student_id and e.status='active'
    join public.class_schedules cs on cs.class_group_id=e.class_group_id and cs.active
    where s.individual_student_id is not null
      and s.status='scheduled'
      and (s.starts_at at time zone 'Asia/Seoul')::date between cs.effective_from and coalesce(cs.effective_to,'infinity'::date)
      and extract(isodow from s.starts_at at time zone 'Asia/Seoul')::int=cs.iso_weekday
      and cs.local_start_time < (s.ends_at at time zone 'Asia/Seoul')::time
      and (cs.local_start_time + make_interval(mins=>cs.duration_minutes))::time > (s.starts_at at time zone 'Asia/Seoul')::time
  )
$$;

-- Existing planner/enrollment triggers call this function after their transaction's final state.
-- Extending it makes later recurring writes see already-created dated individual sessions.
create or replace function public.check_schedule_capacity_write()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if private.schedule_capacity_exceeded() then
    raise exception 'schedule capacity exceeded';
  end if;
  if private.individual_recurring_overlap_exists() then
    raise exception 'individual session overlaps recurring schedule' using errcode='23505';
  end if;
  return null;
end $$;

-- All attendance writers share this student lock and overlap guard. This covers manual group
-- sessions and the recurring generator regardless of whether they run before or after the new RPC.
create function public.reject_overlapping_attendance_expectation()
returns trigger
language plpgsql
security definer
set search_path=''
as $$
declare
  v_session public.class_sessions;
begin
  if new.class_session_id is null or new.status not in ('scheduled','present','late') then
    return new;
  end if;
  if not pg_catalog.pg_try_advisory_xact_lock(
    pg_catalog.hashtextextended('we-math:attendance-expectation:'||new.student_id::text,0)
  ) then
    raise exception 'student attendance schedule busy; retry' using errcode='40001';
  end if;
  select * into v_session from public.class_sessions where id=new.class_session_id;
  if v_session.id is null then
    return new;
  end if;
  if exists(
    select 1
    from public.attendance_records r
    join public.class_sessions s on s.id=r.class_session_id
    where r.student_id=new.student_id
      and r.class_session_id is distinct from new.class_session_id
      and r.status in ('scheduled','present','late')
      and s.status='scheduled'
      and tstzrange(s.starts_at,s.ends_at,'[)') && tstzrange(v_session.starts_at,v_session.ends_at,'[)')
  ) then
    raise exception 'student already has an overlapping class session' using errcode='23505';
  end if;
  return new;
end;
$$;

create trigger reject_overlapping_attendance_expectation
before insert on public.attendance_records
for each row execute function public.reject_overlapping_attendance_expectation();

revoke all on function private.individual_recurring_overlap_exists(), public.reject_overlapping_attendance_expectation()
from public, anon, authenticated, service_role;

create function public.admin_create_individual_class_session(
  p_student_id uuid,
  p_starts_at timestamptz,
  p_ends_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session_id uuid;
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'admin required' using errcode = '42501';
  end if;
  if p_student_id is null or p_starts_at is null or p_ends_at is null or p_ends_at <= p_starts_at then
    raise exception 'student and valid class session time required' using errcode = '22023';
  end if;
  if p_ends_at - p_starts_at > interval '6 hours' then
    raise exception 'class session is too long' using errcode = '22023';
  end if;
  if (p_starts_at at time zone 'Asia/Seoul')::date <> (p_ends_at at time zone 'Asia/Seoul')::date then
    raise exception 'class session must start and end on the same local day' using errcode = '22023';
  end if;

  -- Serialize all manual individual-session creation with the weekly-capacity writers.
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:schedule-capacity', 0)) then
    raise exception 'schedule capacity busy; retry' using errcode = '40001';
  end if;

  perform 1
  from public.students st
  where st.id = p_student_id
    and st.status in ('active', 'returning')
  for update;
  if not found then
    raise exception 'active student required' using errcode = '23503';
  end if;

  -- A student cannot have two live attendance expectations covering the same time.
  if exists (
    select 1
    from public.attendance_records r
    join public.class_sessions s on s.id = r.class_session_id
    where r.student_id = p_student_id
      and s.status = 'scheduled'
      and r.status in ('scheduled', 'present', 'late')
      and tstzrange(s.starts_at, s.ends_at, '[)') && tstzrange(p_starts_at, p_ends_at, '[)')
  ) then
    raise exception 'student already has an overlapping class session' using errcode = '23505';
  end if;

  insert into public.class_sessions (
    class_group_id,
    individual_student_id,
    starts_at,
    ends_at,
    capacity
  ) values (
    null,
    p_student_id,
    p_starts_at,
    p_ends_at,
    1
  ) returning id into v_session_id;

  if private.schedule_capacity_exceeded() then
    raise exception 'schedule capacity exceeded' using errcode = '23514';
  end if;
  if private.individual_recurring_overlap_exists() then
    raise exception 'student already has an overlapping recurring schedule' using errcode = '23505';
  end if;

  insert into public.attendance_records (
    student_id,
    scheduled_at,
    status,
    class_session_id,
    created_by,
    updated_by
  ) values (
    p_student_id,
    p_starts_at,
    'scheduled',
    v_session_id,
    auth.uid(),
    auth.uid()
  );

  return v_session_id;
end;
$$;

revoke all on function public.admin_create_individual_class_session(uuid, timestamptz, timestamptz) from public, anon, service_role;
grant execute on function public.admin_create_individual_class_session(uuid, timestamptz, timestamptz) to authenticated;

-- Keep individual sessions visible in today's operations snapshot. The student name is already a
-- separate field; class_name remains a compatibility label for the existing card renderer.
create or replace function private.operations_session_json(p_attendance_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'attendance_id', r.id,
    'class_session_id', s.id,
    'student_id', st.id,
    'student_name', st.name,
    'grade', st.grade,
    'class_name', coalesce(g.name, '개별수업'),
    'starts_at', s.starts_at,
    'ends_at', s.ends_at,
    'session_status', s.status,
    'missing_after_minutes', s.missing_after_minutes,
    'status', r.status,
    'checked_in_at', r.checked_in_at,
    'checked_out_at', r.checked_out_at,
    'check_in_source', r.check_in_source,
    'checkout_source', r.checkout_source,
    'exception', (
      select jsonb_build_object('id', e.id, 'type', e.exception_type, 'status', e.status, 'expected_arrival_at', e.expected_arrival_at, 'reason_category', e.reason_category)
      from public.attendance_exceptions e
      where e.student_id = r.student_id and e.class_session_id = r.class_session_id and e.status <> 'cancelled'
      order by e.created_at desc limit 1
    ),
    'open_followups', coalesce((
      select jsonb_agg(f.kind order by f.kind) from public.attendance_followups f where f.attendance_id = r.id and f.status = 'open'
    ), '[]'::jsonb),
    'plan_status', (
      select p.status from public.daily_learning_plans p
      where p.student_id = r.student_id and p.plan_date = (s.starts_at at time zone 'Asia/Seoul')::date and p.status in ('published', 'draft')
      order by (p.status = 'published') desc, p.source_revision desc limit 1
    ),
    'messages', coalesce((
      select jsonb_agg(jsonb_build_object('type', m.message_type, 'status', m.status, 'dry_run', m.dry_run) order by m.created_at)
      from public.parent_messages m where m.attendance_id = r.id
    ), '[]'::jsonb),
    'account_linked', st.account_profile_id is not null,
    'learning_device', (
      select jsonb_build_object('session_id', ls.id, 'revision', ls.revision, 'device_id', ls.device_id,
                                'device_name', d.device_name, 'expires_at', ls.expires_at)
      from public.learning_device_sessions ls
      join public.academy_devices d on d.id = ls.device_id
      where ls.attendance_id = r.id and ls.status = 'active' and ls.expires_at > now()
    )
  )
  from public.attendance_records r
  join public.class_sessions s on s.id = r.class_session_id
  left join public.class_groups g on g.id = s.class_group_id
  join public.students st on st.id = r.student_id
  where r.id = p_attendance_id
$$;

revoke all on function private.operations_session_json(uuid) from public, anon, authenticated, service_role;
