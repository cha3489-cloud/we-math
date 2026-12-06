-- Post-consultation learning-time capacity planner. This is a capacity decision record;
-- it never creates, changes, or removes enrollments or fixed class-group schedules.
create table public.schedule_assignments (
  id uuid primary key default gen_random_uuid(),
  inquiry_id uuid not null unique references public.admission_inquiries(id) on delete restrict,
  course_title text not null check (char_length(btrim(course_title)) between 1 and 120),
  unit_title text not null check (char_length(btrim(unit_title)) between 1 and 200),
  mode text not null check (mode in ('basic','intensive')),
  status text not null check (status in ('consulting','trial','confirmed','paused','ended')),
  mix_reviewed boolean not null default false,
  revision integer not null default 1 check (revision > 0),
  created_by uuid not null references public.profiles(id) on delete restrict,
  updated_by uuid not null references public.profiles(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status in ('paused','ended') or mix_reviewed)
);
create table public.schedule_assignment_slots (
  assignment_id uuid not null references public.schedule_assignments(id) on delete cascade,
  weekday smallint not null check (weekday between 1 and 6),
  start_time time not null check (extract(second from start_time)=0 and extract(minute from start_time) in (0,30)),
  end_time time not null,
  primary key (assignment_id, weekday),
  check (end_time > start_time),
  check ((weekday between 1 and 5 and start_time >= time '15:00' and end_time <= time '22:00')
      or (weekday=6 and start_time >= time '11:00' and end_time <= time '20:00'))
);
create table public.schedule_assignment_requests (
  request_id uuid primary key,
  payload_hash text not null,
  response jsonb not null,
  created_at timestamptz not null default now()
);
create table public.schedule_assignment_audit (
  id bigint generated always as identity primary key,
  assignment_id uuid not null,
  action text not null check (action in ('INSERT','UPDATE')),
  before_data jsonb,
  after_data jsonb not null,
  actor_id uuid not null references public.profiles(id) on delete restrict,
  occurred_at timestamptz not null default now()
);
alter table public.schedule_assignments enable row level security;
alter table public.schedule_assignment_slots enable row level security;
alter table public.schedule_assignment_requests enable row level security;
alter table public.schedule_assignment_audit enable row level security;

create policy "admins read schedule assignments" on public.schedule_assignments for select to authenticated using (public.is_admin());
create policy "admins read schedule slots" on public.schedule_assignment_slots for select to authenticated using (public.is_admin());
create policy "admins read schedule audit" on public.schedule_assignment_audit for select to authenticated using (public.is_admin());
revoke all on table public.schedule_assignments, public.schedule_assignment_slots, public.schedule_assignment_requests, public.schedule_assignment_audit from public, anon, authenticated, service_role;
grant select on table public.schedule_assignments, public.schedule_assignment_slots, public.schedule_assignment_audit to authenticated;
revoke all on sequence public.schedule_assignment_audit_id_seq from public, anon, authenticated, service_role;

create function private.schedule_assignment_audit_data(p public.schedule_assignments)
returns jsonb language sql immutable set search_path='' as $$
  select jsonb_build_object('id',p.id,'inquiry_id',p.inquiry_id,'mode',p.mode,'status',p.status,
    'mix_reviewed',p.mix_reviewed,'revision',p.revision,'created_by',p.created_by,'updated_by',p.updated_by,
    'created_at',p.created_at,'updated_at',p.updated_at)
$$;
create function public.audit_schedule_assignment()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  insert into public.schedule_assignment_audit(assignment_id,action,before_data,after_data,actor_id)
  values(new.id,tg_op,case when tg_op='UPDATE' then private.schedule_assignment_audit_data(old) end,
    private.schedule_assignment_audit_data(new),auth.uid());
  return new;
end $$;
create trigger audit_schedule_assignment after insert or update on public.schedule_assignments
for each row execute function public.audit_schedule_assignment();

create function public.reject_schedule_audit_change()
returns trigger language plpgsql security definer set search_path='' as $$ begin raise exception 'audit rows are immutable'; end $$;
create trigger reject_schedule_audit_change before update or delete on public.schedule_assignment_audit
for each row execute function public.reject_schedule_audit_change();
revoke all on function private.schedule_assignment_audit_data(public.schedule_assignments), public.audit_schedule_assignment(), public.reject_schedule_audit_change() from public, anon, authenticated, service_role;

-- One row per occupied source interval. Converted inquiries are represented by their active
-- enrollment/class schedule, not by their old planner decision, preventing double counting.
create function private.schedule_occupancy_sources()
returns table(source_key text, occupancy_status text, mix_label text, weekday smallint, start_time time, end_time time,
  effective_from date, effective_to date)
language sql stable security definer set search_path='' as $$
  select 'assignment:'||a.id::text, a.status,
    concat_ws(' · ',nullif(btrim(i.grade),''),a.course_title,a.unit_title),
    s.weekday, s.start_time, s.end_time, '-infinity'::date, 'infinity'::date
  from public.schedule_assignments a
  join public.schedule_assignment_slots s on s.assignment_id=a.id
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
$$;

create function private.schedule_occupancy_json()
returns jsonb language sql stable security definer set search_path='' as $$
with grid as (
  select d::smallint weekday, t::time start_time, (t+interval '30 minutes')::time end_time
  from generate_series(1,6) d
  cross join lateral generate_series(
    case when d=6 then timestamp '2000-01-01 11:00' else timestamp '2000-01-01 15:00' end,
    case when d=6 then timestamp '2000-01-01 19:30' else timestamp '2000-01-01 21:30' end,
    interval '30 minutes') t
), totals as (
  select g.weekday,g.start_time,g.end_time,
    count(s.source_key) filter(where s.occupancy_status='confirmed')::int confirmed,
    count(s.source_key) filter(where s.occupancy_status in ('consulting','trial'))::int tentative
  from grid g left join private.schedule_occupancy_sources() s
    on s.weekday=g.weekday and s.start_time<g.end_time and s.end_time>g.start_time
    and s.effective_from<=private.kst_today() and s.effective_to>=private.kst_today()
  group by g.weekday,g.start_time,g.end_time
), mixes as (
  select g.weekday,g.start_time,s.mix_label,count(*)::int n
  from grid g join private.schedule_occupancy_sources() s
    on s.weekday=g.weekday and s.start_time<g.end_time and s.end_time>g.start_time
    and s.effective_from<=private.kst_today() and s.effective_to>=private.kst_today()
  group by g.weekday,g.start_time,s.mix_label
)
select coalesce(jsonb_agg(jsonb_build_object('weekday',x.weekday,'start_time',to_char(x.start_time,'HH24:MI'),
  'confirmed',x.confirmed,'tentative',x.tentative,'remaining',greatest(0,6-x.confirmed-x.tentative),
  'mix',coalesce((select jsonb_agg(jsonb_build_object('label',m.mix_label,'count',m.n) order by m.mix_label)
    from mixes m where m.weekday=x.weekday and m.start_time=x.start_time),'[]'::jsonb)) order by x.weekday,x.start_time),'[]'::jsonb)
from totals x
$$;

create function private.schedule_capacity_exceeded()
returns boolean language sql stable security definer set search_path='' as $$
  -- Concurrent occupancy can change only when one source interval starts. Evaluate every
  -- actual source/time/date start rather than the planner's display grid so legacy
  -- Sunday/off-hour or future-effective class schedules cannot bypass the limit.
  select exists(
    select 1
    from private.schedule_occupancy_sources() boundary
    where (select count(*) from private.schedule_occupancy_sources() s
      where s.weekday=boundary.weekday
        and s.start_time<=boundary.start_time
        and s.end_time>boundary.start_time
        and s.effective_from<=boundary.effective_from
        and s.effective_to>=boundary.effective_from)>6
  )
$$;

-- Every occupancy writer takes one transaction advisory lock before changing rows. A busy
-- lock fails with a retryable serialization error instead of waiting behind rows that the
-- caller may already hold. The deferred check sees the transaction's final state, which is
-- essential when an inquiry assignment is replaced by its enrollment in one conversion.
create function public.lock_schedule_capacity_write()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:schedule-capacity',0)) then
    raise exception 'schedule capacity busy; retry' using errcode='40001';
  end if;
  return null;
end $$;
create function public.check_schedule_capacity_write()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if private.schedule_capacity_exceeded() then
    raise exception 'schedule capacity exceeded';
  end if;
  return null;
end $$;

create trigger lock_schedule_capacity_for_enrollments before insert or update or delete on public.enrollments
for each statement execute function public.lock_schedule_capacity_write();
create constraint trigger check_schedule_capacity_for_enrollments after insert or update or delete on public.enrollments
deferrable initially deferred for each row execute function public.check_schedule_capacity_write();
create trigger lock_schedule_capacity_for_admission_inquiries before insert or update or delete on public.admission_inquiries
for each statement execute function public.lock_schedule_capacity_write();
create constraint trigger check_schedule_capacity_for_admission_inquiries after insert or update or delete on public.admission_inquiries
deferrable initially deferred for each row execute function public.check_schedule_capacity_write();
create trigger lock_schedule_capacity_for_class_schedules before insert or update or delete on public.class_schedules
for each statement execute function public.lock_schedule_capacity_write();
create constraint trigger check_schedule_capacity_for_class_schedules after insert or update or delete on public.class_schedules
deferrable initially deferred for each row execute function public.check_schedule_capacity_write();
create trigger lock_schedule_capacity_for_class_groups before insert or update or delete on public.class_groups
for each statement execute function public.lock_schedule_capacity_write();
create constraint trigger check_schedule_capacity_for_class_groups after insert or update or delete on public.class_groups
deferrable initially deferred for each row execute function public.check_schedule_capacity_write();
create trigger lock_schedule_capacity_for_courses before insert or update or delete on public.courses
for each statement execute function public.lock_schedule_capacity_write();
create constraint trigger check_schedule_capacity_for_courses after insert or update or delete on public.courses
deferrable initially deferred for each row execute function public.check_schedule_capacity_write();

revoke all on function private.schedule_capacity_exceeded(), public.lock_schedule_capacity_write(), public.check_schedule_capacity_write()
from public, anon, authenticated, service_role;

create function public.admin_schedule_planner()
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
  return jsonb_build_object(
    'inquiries',coalesce((select jsonb_agg(jsonb_build_object('id',i.id,'student_name',i.student_name,'grade',i.grade,'state',i.state,'converted_student_id',i.converted_student_id) order by i.updated_at desc)
      from public.admission_inquiries i where i.state in ('consulted','decision_pending')),'[]'::jsonb),
    'assignments',coalesce((select jsonb_agg(to_jsonb(a) || jsonb_build_object('slots',coalesce((select jsonb_agg(jsonb_build_object('weekday',s.weekday,'start_time',to_char(s.start_time,'HH24:MI'),'end_time',to_char(s.end_time,'HH24:MI')) order by s.weekday) from public.schedule_assignment_slots s where s.assignment_id=a.id),'[]'::jsonb)) order by a.updated_at desc) from public.schedule_assignments a),'[]'::jsonb),
    'occupancy',private.schedule_occupancy_json(), 'capacity',6);
end $$;

create function public.admin_save_schedule_assignment(
 p_request_id uuid,p_inquiry_id uuid,p_expected_revision integer,p_course_title text,p_unit_title text,
 p_mode text,p_status text,p_mix_reviewed boolean,p_slots jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_hash text; v_old public.schedule_assignments; v_assignment public.schedule_assignments;
  v_slot jsonb; v_weekday int; v_start time; v_duration int; v_response jsonb; v_existing record;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
  if p_expected_revision is null then raise exception 'schedule assignment changed' using errcode='40001'; end if;
  if p_request_id is null or p_inquiry_id is null
     or btrim(coalesce(p_course_title,''))='' or btrim(coalesce(p_unit_title,''))=''
     or p_mode not in ('basic','intensive') or p_status not in ('consulting','trial','confirmed','paused','ended')
     or jsonb_typeof(p_slots)<>'array' then raise exception 'invalid schedule assignment'; end if;
  v_hash:=encode(sha256(convert_to(jsonb_build_object('inquiry',p_inquiry_id,'expected',p_expected_revision,'course',btrim(p_course_title),'unit',btrim(p_unit_title),'mode',p_mode,'status',p_status,'reviewed',p_mix_reviewed,'slots',p_slots)::text,'UTF8')),'hex');
  -- Fail closed instead of waiting behind an occupancy writer that may hold overlapping rows.
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:schedule-capacity',0)) then
    raise exception 'schedule capacity busy; retry' using errcode='40001';
  end if;
  select payload_hash,response into v_existing from public.schedule_assignment_requests where request_id=p_request_id;
  if found then
    if v_existing.payload_hash<>v_hash then raise exception 'schedule request conflict' using errcode='23505'; end if;
    return v_existing.response;
  end if;
  -- Planner decisions share the same serialization boundary as every canonical occupancy writer.
  if not exists(select 1 from public.admission_inquiries where id=p_inquiry_id and state in ('consulted','decision_pending')) then
    raise exception 'eligible consultation inquiry required';
  end if;
  select * into v_old from public.schedule_assignments where inquiry_id=p_inquiry_id for update;
  if found then
    if v_old.revision<>p_expected_revision then raise exception 'schedule assignment changed' using errcode='40001'; end if;
  elsif p_expected_revision<>0 then raise exception 'schedule assignment changed' using errcode='40001'; end if;
  if p_status in ('consulting','trial','confirmed') and not coalesce(p_mix_reviewed,false) then raise exception 'course mix review required'; end if;
  if p_mode='basic' and (jsonb_array_length(p_slots)<>3 or exists(select 1 from jsonb_array_elements(p_slots) x where (x->>'weekday')::int not between 1 and 5)) then
    raise exception 'basic mode requires exactly 3 weekdays';
  end if;
  if p_mode='intensive' and (jsonb_array_length(p_slots)<>3 or
      (select count(*) from jsonb_array_elements(p_slots) x where (x->>'weekday')::int between 1 and 5)<>2 or
      (select count(*) from jsonb_array_elements(p_slots) x where (x->>'weekday')::int=6)<>1) then
    raise exception 'intensive mode requires 2 weekdays and Saturday';
  end if;
  if (select count(distinct (x->>'weekday')::int) from jsonb_array_elements(p_slots)x)<>3 then raise exception 'duplicate schedule weekday'; end if;
  v_duration:=case when p_mode='intensive' then 120 else 120 end;
  if found then
    update public.schedule_assignments set course_title=btrim(p_course_title),unit_title=btrim(p_unit_title),mode=p_mode,status=p_status,
      mix_reviewed=coalesce(p_mix_reviewed,false),revision=revision+1,updated_by=auth.uid(),updated_at=now()
      where id=v_old.id returning * into v_assignment;
    delete from public.schedule_assignment_slots where assignment_id=v_assignment.id;
  else
    insert into public.schedule_assignments(inquiry_id,course_title,unit_title,mode,status,mix_reviewed,created_by,updated_by)
      values(p_inquiry_id,btrim(p_course_title),btrim(p_unit_title),p_mode,p_status,coalesce(p_mix_reviewed,false),auth.uid(),auth.uid()) returning * into v_assignment;
  end if;
  for v_slot in select value from jsonb_array_elements(p_slots) loop
    begin v_weekday:=(v_slot->>'weekday')::int; v_start:=(v_slot->>'start_time')::time;
    exception when others then raise exception 'invalid schedule slot'; end;
    if extract(second from v_start)<>0 or extract(minute from v_start) not in (0,30) then raise exception '30-minute starts required'; end if;
    if p_mode='intensive' and v_weekday=6 then v_duration:=180; else v_duration:=120; end if;
    if (v_weekday between 1 and 5 and (v_start<time '15:00' or v_start+make_interval(mins=>v_duration)>time '22:00'))
      or (v_weekday=6 and (v_start<time '11:00' or v_start+make_interval(mins=>v_duration)>time '20:00')) then raise exception 'slot outside operating hours'; end if;
    insert into public.schedule_assignment_slots values(v_assignment.id,v_weekday,v_start,(v_start+make_interval(mins=>v_duration))::time);
  end loop;
  if private.schedule_capacity_exceeded() then raise exception 'schedule capacity exceeded'; end if;
  v_response:=jsonb_build_object('result','saved','assignment',to_jsonb(v_assignment)||jsonb_build_object('slots',p_slots),'occupancy',private.schedule_occupancy_json());
  insert into public.schedule_assignment_requests values(p_request_id,v_hash,v_response,now());
  return v_response;
end $$;

revoke all on function private.schedule_occupancy_sources(), private.schedule_occupancy_json(), private.schedule_capacity_exceeded() from public, anon, authenticated, service_role;
revoke all on function public.admin_schedule_planner(), public.admin_save_schedule_assignment(uuid,uuid,integer,text,text,text,text,boolean,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.admin_schedule_planner(), public.admin_save_schedule_assignment(uuid,uuid,integer,text,text,text,text,boolean,jsonb) to authenticated;
