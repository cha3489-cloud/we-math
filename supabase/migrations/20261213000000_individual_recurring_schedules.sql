-- Weekly individual-student schedules. Manual individual class sessions remain one-off makeup/temporary rows.
create table public.individual_recurring_schedules (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.students(id) on delete restrict,
  mode text not null check (mode in ('basic','intensive')),
  effective_from date not null,
  effective_to date,
  active boolean not null default true,
  revision integer not null check (revision > 0),
  created_by uuid not null references public.profiles(id) on delete restrict,
  updated_by uuid not null references public.profiles(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (effective_to is null or effective_to >= effective_from)
);
create unique index individual_recurring_schedules_active_student_idx
  on public.individual_recurring_schedules(student_id) where active;
create table public.individual_recurring_schedule_slots (
  id uuid primary key default gen_random_uuid(),
  schedule_id uuid not null references public.individual_recurring_schedules(id) on delete restrict,
  weekday smallint not null check (weekday between 1 and 6),
  start_time time not null check (extract(second from start_time)=0 and extract(minute from start_time) in (0,30)),
  duration_minutes integer not null check (duration_minutes in (120,180)),
  unique(schedule_id,weekday),
  check ((weekday between 1 and 5 and duration_minutes=120 and start_time >= time '15:00' and start_time + make_interval(mins=>duration_minutes) <= time '22:00')
      or (weekday=6 and duration_minutes=180 and start_time >= time '11:00' and start_time + make_interval(mins=>duration_minutes) <= time '20:00'))
);
create table public.individual_recurring_schedule_requests (
  request_id uuid primary key,
  payload_hash text not null,
  response jsonb not null,
  created_at timestamptz not null default now()
);
create table public.individual_registration_requests (
  request_id uuid primary key,
  payload_hash text not null,
  student_id uuid not null references public.students(id) on delete restrict,
  response jsonb not null,
  created_at timestamptz not null default now()
);
create table public.individual_recurring_schedule_audit (
  id bigint generated always as identity primary key,
  schedule_id uuid not null,
  action text not null check (action in ('INSERT','UPDATE')),
  before_data jsonb,
  after_data jsonb not null,
  actor_id uuid not null references public.profiles(id) on delete restrict,
  occurred_at timestamptz not null default now()
);

alter table public.individual_recurring_schedules enable row level security;
alter table public.individual_recurring_schedule_slots enable row level security;
alter table public.individual_recurring_schedule_requests enable row level security;
alter table public.individual_registration_requests enable row level security;
alter table public.individual_recurring_schedule_audit enable row level security;
create policy "admins read individual recurring schedules" on public.individual_recurring_schedules for select to authenticated using (public.is_admin());
create policy "admins read individual recurring slots" on public.individual_recurring_schedule_slots for select to authenticated using (public.is_admin());
create policy "admins read individual recurring audit" on public.individual_recurring_schedule_audit for select to authenticated using (public.is_admin());
revoke all on table public.individual_recurring_schedules, public.individual_recurring_schedule_slots,
  public.individual_recurring_schedule_requests, public.individual_registration_requests,
  public.individual_recurring_schedule_audit from public, anon, authenticated, service_role;
grant select on table public.individual_recurring_schedules, public.individual_recurring_schedule_slots,
  public.individual_recurring_schedule_audit to authenticated;
revoke all on sequence public.individual_recurring_schedule_audit_id_seq from public, anon, authenticated, service_role;

create function private.individual_recurring_audit_data(p public.individual_recurring_schedules)
returns jsonb language sql immutable set search_path='' as $$
 select jsonb_build_object('id',p.id,'student_id',p.student_id,'mode',p.mode,'effective_from',p.effective_from,
   'effective_to',p.effective_to,'active',p.active,'revision',p.revision,'created_by',p.created_by,
   'updated_by',p.updated_by,'created_at',p.created_at,'updated_at',p.updated_at)
$$;
create function public.audit_individual_recurring_schedule()
returns trigger language plpgsql security definer set search_path='' as $$
begin
 insert into public.individual_recurring_schedule_audit(schedule_id,action,before_data,after_data,actor_id)
 values(new.id,tg_op,case when tg_op='UPDATE' then private.individual_recurring_audit_data(old) end,
   private.individual_recurring_audit_data(new),auth.uid());
 return new;
end $$;
create trigger audit_individual_recurring_schedule after insert or update on public.individual_recurring_schedules
for each row execute function public.audit_individual_recurring_schedule();
create trigger reject_individual_recurring_audit_change before update or delete on public.individual_recurring_schedule_audit
for each row execute function public.reject_schedule_audit_change();
revoke all on function private.individual_recurring_audit_data(public.individual_recurring_schedules),
 public.audit_individual_recurring_schedule() from public, anon, authenticated, service_role;

-- Durable runtime source key. A manual individual session has neither recurring source column.
alter table public.class_sessions add column individual_schedule_slot_id uuid references public.individual_recurring_schedule_slots(id) on delete restrict;
alter table public.class_sessions drop constraint class_sessions_schedule_source_check;
alter table public.class_sessions add constraint class_sessions_recurring_source_check check (
  num_nonnulls(schedule_id,individual_schedule_slot_id) <= 1
  and ((session_date is null) = (schedule_id is null and individual_schedule_slot_id is null))
);
alter table public.class_sessions add constraint class_sessions_individual_recurring_source_key unique(individual_schedule_slot_id,session_date);

create or replace function private.prepare_class_session_row()
returns trigger language plpgsql security definer set search_path='' as $$
declare v_system boolean := coalesce(private.trusted_actor()='system',false); v_slot_student uuid;
begin
 if not v_system and (auth.uid() is null or not public.is_admin()) then raise exception 'admin required' using errcode='42501'; end if;
 if tg_op='INSERT' then
  new.created_by:=case when v_system then null else auth.uid() end;
  new.created_via:=case when v_system then 'system' else 'admin' end;
  new.created_at:=now();
  if not v_system and (new.schedule_id is not null or new.individual_schedule_slot_id is not null) then
   raise exception 'scheduled sessions are generated by the system' using errcode='42501';
  end if;
 else
  if new.schedule_id is distinct from old.schedule_id or new.individual_schedule_slot_id is distinct from old.individual_schedule_slot_id
     or new.session_date is distinct from old.session_date then raise exception 'class session source is immutable' using errcode='42501'; end if;
  new.created_by:=old.created_by; new.created_via:=old.created_via; new.created_at:=old.created_at;
 end if;
 if new.schedule_id is not null and (new.class_group_id is null or new.individual_student_id is not null) then
  raise exception 'class session source owner mismatch' using errcode='23514';
 elsif new.individual_schedule_slot_id is not null then
  select s.student_id into v_slot_student from public.individual_recurring_schedule_slots sl
   join public.individual_recurring_schedules s on s.id=sl.schedule_id where sl.id=new.individual_schedule_slot_id;
  if new.class_group_id is not null or new.individual_student_id is null or v_slot_student is distinct from new.individual_student_id then
   raise exception 'class session source owner mismatch' using errcode='23514';
  end if;
 end if;
 new.updated_by:=case when v_system then null else auth.uid() end; new.updated_at:=now(); return new;
end $$;

-- Canonical occupancy: consultation decisions, group recurring enrollment seats, individual recurring
-- slots, and manual one-offs. Generated recurring runtime rows are intentionally excluded.
create or replace function private.schedule_occupancy_sources()
returns table(source_key text, occupancy_status text, mix_label text, weekday smallint, start_time time, end_time time,
 effective_from date,effective_to date)
language sql stable security definer set search_path='' as $$
 select 'assignment:'||a.id,a.status,concat_ws(' · ',nullif(btrim(i.grade),''),a.course_title,a.unit_title),
   s.weekday,s.start_time,s.end_time,'-infinity'::date,'infinity'::date
 from public.schedule_assignments a join public.schedule_assignment_slots s on s.assignment_id=a.id
 join public.admission_inquiries i on i.id=a.inquiry_id
 where a.status in ('consulting','trial','confirmed') and i.converted_student_id is null
 union all
 select 'enrollment:'||e.id,'confirmed',concat_ws(' · ',nullif(btrim(st.grade),''),c.name,g.name),cs.iso_weekday,cs.local_start_time,
   (cs.local_start_time+make_interval(mins=>cs.duration_minutes))::time,
   greatest(cs.effective_from,e.enrolled_on),least(coalesce(cs.effective_to,'infinity'::date),coalesce(e.ended_on,'infinity'::date))
 from public.enrollments e join public.students st on st.id=e.student_id join public.courses c on c.id=e.course_id and c.is_active
 join public.class_groups g on g.id=e.class_group_id and g.is_active join public.class_schedules cs on cs.class_group_id=g.id and cs.active
 where e.status='active' and greatest(cs.effective_from,e.enrolled_on)<=least(coalesce(cs.effective_to,'infinity'::date),coalesce(e.ended_on,'infinity'::date))
   and least(coalesce(cs.effective_to,'infinity'::date),coalesce(e.ended_on,'infinity'::date))>=private.kst_today()
 union all
 select 'individual-recurring:'||sl.id,'confirmed',concat_ws(' · ',nullif(btrim(st.grade),''),'개별수업'),sl.weekday,sl.start_time,
   (sl.start_time+make_interval(mins=>sl.duration_minutes))::time,s.effective_from,coalesce(s.effective_to,'infinity'::date)
 from public.individual_recurring_schedules s join public.individual_recurring_schedule_slots sl on sl.schedule_id=s.id
 join public.students st on st.id=s.student_id and st.status in ('active','returning')
 where s.active and (s.effective_to is null or s.effective_to>=private.kst_today())
 union all
 select 'individual-session:'||cs.id,'confirmed',concat_ws(' · ',nullif(btrim(st.grade),''),'개별수업'),
   extract(isodow from cs.starts_at at time zone 'Asia/Seoul')::smallint,(cs.starts_at at time zone 'Asia/Seoul')::time,
   (cs.ends_at at time zone 'Asia/Seoul')::time,(cs.starts_at at time zone 'Asia/Seoul')::date,(cs.starts_at at time zone 'Asia/Seoul')::date
 from public.class_sessions cs join public.students st on st.id=cs.individual_student_id
 where cs.individual_student_id is not null and cs.individual_schedule_slot_id is null and cs.status='scheduled'
 union all
 select 'group-session:'||cs.id||':'||ar.student_id,'confirmed',concat_ws(' · ',nullif(btrim(st.grade),''),g.name),
   extract(isodow from cs.starts_at at time zone 'Asia/Seoul')::smallint,(cs.starts_at at time zone 'Asia/Seoul')::time,
   (cs.ends_at at time zone 'Asia/Seoul')::time,(cs.starts_at at time zone 'Asia/Seoul')::date,(cs.starts_at at time zone 'Asia/Seoul')::date
 from public.class_sessions cs join public.class_groups g on g.id=cs.class_group_id
 join public.attendance_records ar on ar.class_session_id=cs.id and ar.status in ('scheduled','present','late')
 join public.students st on st.id=ar.student_id
 where cs.class_group_id is not null and cs.schedule_id is null and cs.status='scheduled'
$$;

-- Detect any student's recurring individual slot overlapping a manual/runtime non-own session or a group recurring enrollment.
create or replace function private.individual_recurring_overlap_exists()
returns boolean language sql stable security definer set search_path='' as $$
 select exists(
  select 1 from public.individual_recurring_schedules ir
  join public.individual_recurring_schedule_slots sl on sl.schedule_id=ir.id
  join public.students ist on ist.id=ir.student_id and ist.status in ('active','returning')
  join public.attendance_records ar on ar.student_id=ir.student_id and ar.status in ('scheduled','present','late')
  join public.class_sessions cs on cs.id=ar.class_session_id and cs.status='scheduled'
  where ir.active
   and not exists(
    select 1 from public.individual_recurring_schedule_slots source_slot
    where source_slot.id=cs.individual_schedule_slot_id and source_slot.schedule_id=ir.id
   )
   and (cs.starts_at at time zone 'Asia/Seoul')::date between ir.effective_from and coalesce(ir.effective_to,'infinity'::date)
   and extract(isodow from cs.starts_at at time zone 'Asia/Seoul')::int=sl.weekday
   and sl.start_time < (cs.ends_at at time zone 'Asia/Seoul')::time
   and sl.start_time+make_interval(mins=>sl.duration_minutes) > (cs.starts_at at time zone 'Asia/Seoul')::time
  union all
  select 1 from public.individual_recurring_schedules ir
  join public.individual_recurring_schedule_slots sl on sl.schedule_id=ir.id
  join public.students ist on ist.id=ir.student_id and ist.status in ('active','returning')
  join public.class_sessions cs on cs.individual_student_id=ir.student_id and cs.status='scheduled' and cs.individual_schedule_slot_id is null
  where ir.active and (cs.starts_at at time zone 'Asia/Seoul')::date between ir.effective_from and coalesce(ir.effective_to,'infinity'::date)
   and extract(isodow from cs.starts_at at time zone 'Asia/Seoul')::int=sl.weekday
   and sl.start_time < (cs.ends_at at time zone 'Asia/Seoul')::time
   and sl.start_time+make_interval(mins=>sl.duration_minutes) > (cs.starts_at at time zone 'Asia/Seoul')::time
  union all
  select 1 from public.individual_recurring_schedules ir
  join public.individual_recurring_schedule_slots sl on sl.schedule_id=ir.id
  join public.students ist on ist.id=ir.student_id and ist.status in ('active','returning')
  join public.enrollments e on e.student_id=ir.student_id and e.status='active'
  join public.class_schedules gs on gs.class_group_id=e.class_group_id and gs.active and gs.iso_weekday=sl.weekday
  where ir.active
   and ir.effective_from<=least(coalesce(gs.effective_to,'infinity'::date),coalesce(e.ended_on,'infinity'::date))
   and greatest(gs.effective_from,e.enrolled_on)<=coalesce(ir.effective_to,'infinity'::date)
   and sl.start_time < gs.local_start_time+make_interval(mins=>gs.duration_minutes)
   and sl.start_time+make_interval(mins=>sl.duration_minutes) > gs.local_start_time
  union all
  select 1 from public.class_sessions cs
  join public.enrollments e on e.student_id=cs.individual_student_id and e.status='active'
  join public.class_schedules gs on gs.class_group_id=e.class_group_id and gs.active
  where cs.individual_student_id is not null and cs.individual_schedule_slot_id is null and cs.status='scheduled'
   and (cs.starts_at at time zone 'Asia/Seoul')::date between greatest(gs.effective_from,e.enrolled_on)
     and least(coalesce(gs.effective_to,'infinity'::date),coalesce(e.ended_on,'infinity'::date))
   and extract(isodow from cs.starts_at at time zone 'Asia/Seoul')::int=gs.iso_weekday
   and gs.local_start_time < (cs.ends_at at time zone 'Asia/Seoul')::time
   and gs.local_start_time+make_interval(mins=>gs.duration_minutes) > (cs.starts_at at time zone 'Asia/Seoul')::time
 )
$$;

create trigger lock_capacity_for_individual_recurring before insert or update or delete on public.individual_recurring_schedules
for each statement execute function public.lock_schedule_capacity_write();
create constraint trigger check_capacity_for_individual_recurring after insert or update or delete on public.individual_recurring_schedules
deferrable initially deferred for each row execute function public.check_schedule_capacity_write();
create trigger lock_capacity_for_individual_recurring_slots before insert or update or delete on public.individual_recurring_schedule_slots
for each statement execute function public.lock_schedule_capacity_write();
create constraint trigger check_capacity_for_individual_recurring_slots after insert or update or delete on public.individual_recurring_schedule_slots
deferrable initially deferred for each row execute function public.check_schedule_capacity_write();
-- A paused/withdrawn student does not occupy a recurring individual slot. Re-activation is therefore
-- an occupancy write and must serialize/check just like schedule and enrollment changes.
create trigger lock_capacity_for_individual_student_status before update of status on public.students
for each statement execute function public.lock_schedule_capacity_write();
create function public.deactivate_individual_schedule_for_student_lifecycle()
returns trigger language plpgsql security definer set search_path='' as $$
declare v_schedule_id uuid;
begin
 if old.status in ('active','returning') and new.status in ('paused','withdrawn') then
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:attendance-expectation:'||old.id::text,0)) then
   raise exception 'student attendance schedule busy; retry' using errcode='40001'; end if;
  select id into v_schedule_id from public.individual_recurring_schedules where student_id=old.id and active for update;
  if v_schedule_id is not null then
   update public.individual_recurring_schedules set active=false,updated_by=auth.uid(),updated_at=now() where id=v_schedule_id;
   update public.class_sessions cs set status='cancelled'
    where cs.individual_schedule_slot_id in (select id from public.individual_recurring_schedule_slots where schedule_id=v_schedule_id)
     and cs.status='scheduled' and cs.starts_at>now()
     and not exists(select 1 from public.attendance_records ar where ar.class_session_id=cs.id and ar.status<>'scheduled');
  end if;
 end if;
 return new;
end $$;
create trigger deactivate_individual_schedule_for_student_lifecycle before update of status on public.students
for each row execute function public.deactivate_individual_schedule_for_student_lifecycle();
revoke all on function public.deactivate_individual_schedule_for_student_lifecycle() from public,anon,authenticated,service_role;
create trigger check_capacity_for_individual_student_status after update of status on public.students
for each row when (old.status not in ('active','returning') and new.status in ('active','returning'))
execute function public.check_schedule_capacity_write();

-- Every attendance writer uses one interoperable lock order: global capacity, then student UUID.
create or replace function public.reject_overlapping_attendance_expectation()
returns trigger language plpgsql security definer set search_path='' as $$
declare v_session public.class_sessions;
begin
 if new.class_session_id is null or new.status not in ('scheduled','present','late') then return new; end if;
 if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:schedule-capacity',0)) then
  raise exception 'schedule capacity busy; retry' using errcode='40001'; end if;
 if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:attendance-expectation:'||new.student_id::text,0)) then
  raise exception 'student attendance schedule busy; retry' using errcode='40001'; end if;
 select * into v_session from public.class_sessions where id=new.class_session_id;
 if v_session.individual_student_id is not null and new.student_id is distinct from v_session.individual_student_id then
  raise exception 'attendance student owner mismatch' using errcode='23514';
 end if;
 if v_session.id is not null and exists(select 1 from public.attendance_records r join public.class_sessions s on s.id=r.class_session_id
  where r.student_id=new.student_id and r.class_session_id is distinct from new.class_session_id
   and r.status in ('scheduled','present','late') and s.status='scheduled'
   and tstzrange(s.starts_at,s.ends_at,'[)') && tstzrange(v_session.starts_at,v_session.ends_at,'[)')) then
  raise exception 'student already has an overlapping class session' using errcode='23505';
 end if;
 return new;
end $$;

-- Preserve legacy manual-group creation while making its attendance seats canonical occupancy.
create or replace function public.admin_create_class_session(p_class_group_id uuid,p_starts_at timestamptz,p_ends_at timestamptz,p_capacity integer default 8)
returns uuid language plpgsql security definer set search_path='' as $$
declare v_session_id uuid; v_student uuid;
begin
 if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
 if p_starts_at is null or p_ends_at is null or p_ends_at<=p_starts_at then raise exception 'invalid class session time' using errcode='22023'; end if;
 if (p_starts_at at time zone 'Asia/Seoul')::date is distinct from (p_ends_at at time zone 'Asia/Seoul')::date then
  raise exception 'class session must start and end on the same Asia/Seoul calendar date' using errcode='22023';
 end if;
 if p_ends_at-p_starts_at>interval '6 hours' then raise exception 'class session is too long' using errcode='22023'; end if;
 if not exists(select 1 from public.class_groups where id=p_class_group_id and is_active) then raise exception 'active class group required' using errcode='23503'; end if;
 if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:schedule-capacity',0)) then raise exception 'schedule capacity busy; retry' using errcode='40001'; end if;
 for v_student in select e.student_id from public.enrollments e join public.students st on st.id=e.student_id
  where e.class_group_id=p_class_group_id and e.status='active' and st.status in ('active','returning')
   and e.enrolled_on<=(p_starts_at at time zone 'Asia/Seoul')::date and (e.ended_on is null or e.ended_on>=(p_starts_at at time zone 'Asia/Seoul')::date)
  order by e.student_id loop
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:attendance-expectation:'||v_student::text,0)) then raise exception 'student attendance schedule busy; retry' using errcode='40001'; end if;
 end loop;
 insert into public.class_sessions(class_group_id,starts_at,ends_at,capacity) values(p_class_group_id,p_starts_at,p_ends_at,coalesce(p_capacity,8)) returning id into v_session_id;
 insert into public.attendance_records(student_id,scheduled_at,status,class_session_id,created_by,updated_by)
 select e.student_id,p_starts_at,'scheduled',v_session_id,auth.uid(),auth.uid() from public.enrollments e join public.students st on st.id=e.student_id
 where e.class_group_id=p_class_group_id and e.status='active' and st.status in ('active','returning')
  and e.enrolled_on<=(p_starts_at at time zone 'Asia/Seoul')::date and (e.ended_on is null or e.ended_on>=(p_starts_at at time zone 'Asia/Seoul')::date)
 order by e.student_id on conflict do nothing;
 if private.schedule_capacity_exceeded() then raise exception 'schedule capacity exceeded' using errcode='23514'; end if;
 return v_session_id;
end $$;

create function private.individual_recurring_json(p_student_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object('id',s.id,'student_id',s.student_id,'mode',s.mode,'effective_from',s.effective_from,
   'effective_to',s.effective_to,'active',s.active,'revision',s.revision,
   'slots',coalesce((select jsonb_agg(jsonb_build_object('weekday',sl.weekday,
   'start_time',to_char(sl.start_time,'HH24:MI'),'duration_minutes',sl.duration_minutes) order by sl.weekday)
   from public.individual_recurring_schedule_slots sl where sl.schedule_id=s.id),'[]'::jsonb))
 from public.individual_recurring_schedules s where s.student_id=p_student_id and s.active
$$;
create function private.individual_registration_graph(p_student_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object(
   'result','registered','student_id',s.id,
   'student',jsonb_build_object('id',s.id,'name',s.name,'grade',s.grade,'school',s.school,'status',s.status,
     'is_test_data',s.is_test_data,'registered_on',s.registered_on,'note',s.note),
   'primary_guardian',(select jsonb_build_object(
      'id',g.id,'student_id',g.student_id,'is_primary',g.is_primary,'name',g.name,'phone',g.phone)
     from public.guardians g where g.student_id=s.id and g.is_primary),
   'schedule',private.individual_recurring_json(s.id))
 from public.students s where s.id=p_student_id
$$;
create function public.admin_get_individual_recurring_schedule(p_student_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
 return private.individual_recurring_json(p_student_id);
end $$;

create function public.admin_save_individual_recurring_schedule(p_request_id uuid,p_student_id uuid,p_expected_revision integer,
 p_mode text,p_effective_from date,p_effective_to date,p_slots jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_hash text; v_old public.individual_recurring_schedules; v_new public.individual_recurring_schedules;
 v_slot jsonb; v_weekday int; v_start time; v_duration int; v_response jsonb; v_existing record;
begin
 if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
 if p_request_id is null or p_student_id is null or p_expected_revision is null or p_mode not in ('basic','intensive')
  or p_effective_from is null or (p_effective_to is not null and p_effective_to<p_effective_from) or jsonb_typeof(p_slots)<>'array'
 then raise exception 'invalid individual recurring schedule'; end if;
 v_hash:=encode(sha256(convert_to(jsonb_build_object('student',p_student_id,'expected',p_expected_revision,'mode',p_mode,
  'from',p_effective_from,'to',p_effective_to,'slots',p_slots)::text,'UTF8')),'hex');
 if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:schedule-capacity',0)) then
  raise exception 'schedule capacity busy; retry' using errcode='40001'; end if;
 if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:attendance-expectation:'||p_student_id::text,0)) then
  raise exception 'student attendance schedule busy; retry' using errcode='40001'; end if;
 select payload_hash,response into v_existing from public.individual_recurring_schedule_requests where request_id=p_request_id;
 if found then if v_existing.payload_hash<>v_hash then raise exception 'individual schedule request conflict' using errcode='23505'; end if; return v_existing.response; end if;
 perform 1 from public.students where id=p_student_id and status in ('active','returning') for update;
 if not found then raise exception 'active student required' using errcode='23503'; end if;
 select * into v_old from public.individual_recurring_schedules where student_id=p_student_id and active for update;
 if found then
  if v_old.revision<>p_expected_revision then raise exception 'individual schedule changed' using errcode='40001'; end if;
  update public.individual_recurring_schedules set active=false,updated_by=auth.uid(),updated_at=now() where id=v_old.id;
  update public.class_sessions cs set status='cancelled'
   where cs.individual_schedule_slot_id in (select id from public.individual_recurring_schedule_slots where schedule_id=v_old.id)
    and cs.status='scheduled' and cs.starts_at>now()
    and not exists(select 1 from public.attendance_records ar where ar.class_session_id=cs.id and ar.status<>'scheduled');
 elsif p_expected_revision<>0 then raise exception 'individual schedule changed' using errcode='40001'; end if;
 if p_mode='basic' and (jsonb_array_length(p_slots)<>3 or exists(select 1 from jsonb_array_elements(p_slots)x where (x->>'weekday')::int not between 1 and 5)) then
  raise exception 'basic mode requires exactly 3 weekdays'; end if;
 if p_mode='intensive' and (jsonb_array_length(p_slots)<>3 or (select count(*) from jsonb_array_elements(p_slots)x where (x->>'weekday')::int between 1 and 5)<>2
  or (select count(*) from jsonb_array_elements(p_slots)x where (x->>'weekday')::int=6)<>1) then raise exception 'intensive mode requires 2 weekdays and Saturday'; end if;
 if (select count(distinct (x->>'weekday')::int) from jsonb_array_elements(p_slots)x)<>3 then raise exception 'duplicate schedule weekday'; end if;
 insert into public.individual_recurring_schedules(student_id,mode,effective_from,effective_to,revision,created_by,updated_by)
 values(p_student_id,p_mode,p_effective_from,p_effective_to,coalesce(v_old.revision,0)+1,auth.uid(),auth.uid()) returning * into v_new;
 for v_slot in select value from jsonb_array_elements(p_slots) loop
  begin v_weekday:=(v_slot->>'weekday')::int; v_start:=(v_slot->>'start_time')::time; exception when others then raise exception 'invalid schedule slot'; end;
  if extract(second from v_start)<>0 or extract(minute from v_start) not in (0,30) then raise exception '30-minute starts required'; end if;
  v_duration:=case when p_mode='intensive' and v_weekday=6 then 180 else 120 end;
  if (v_weekday between 1 and 5 and (v_start<time '15:00' or v_start+make_interval(mins=>v_duration)>time '22:00'))
    or (v_weekday=6 and (v_start<time '11:00' or v_start+make_interval(mins=>v_duration)>time '20:00')) then raise exception 'slot outside operating hours'; end if;
  insert into public.individual_recurring_schedule_slots(schedule_id,weekday,start_time,duration_minutes) values(v_new.id,v_weekday,v_start,v_duration);
 end loop;
 if private.individual_recurring_overlap_exists() then raise exception 'individual recurring schedule overlaps existing student session'; end if;
 if private.schedule_capacity_exceeded() then raise exception 'schedule capacity exceeded'; end if;
 v_response:=jsonb_build_object('result','saved','schedule',private.individual_recurring_json(p_student_id));
 insert into public.individual_recurring_schedule_requests values(p_request_id,v_hash,v_response,now()); return v_response;
end $$;

create function public.admin_register_student_with_individual_schedule(
 p_request_id uuid,p_name text,p_grade text,p_school text,p_status text,p_is_test_data boolean,
 p_guardian_name text,p_guardian_phone text,p_registered_on date,p_note text,
 p_schedule_mode text,p_schedule_effective_from date,p_schedule_effective_to date,p_schedule_slots jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_hash text; v_existing record; v_student_id uuid; v_saved jsonb; v_response jsonb;
begin
 if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
 if p_request_id is null then raise exception 'registration request id required' using errcode='22023'; end if;
 if p_registered_on is null then raise exception 'registered date required' using errcode='22023'; end if;
 if p_status not in ('active','returning') then raise exception 'registration schedule requires active student' using errcode='22023'; end if;
 v_hash:=encode(sha256(convert_to(jsonb_build_object(
  'name',p_name,'grade',p_grade,'school',p_school,'status',p_status,'test',p_is_test_data,
  'guardian_name',p_guardian_name,'guardian_phone',p_guardian_phone,'registered_on',p_registered_on,'note',p_note,
  'mode',p_schedule_mode,'from',p_schedule_effective_from,'to',p_schedule_effective_to,'slots',p_schedule_slots)::text,'UTF8')),'hex');
 if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:schedule-capacity',0)) then
  raise exception 'schedule capacity busy; retry' using errcode='40001'; end if;
 select payload_hash,student_id,response into v_existing from public.individual_registration_requests where request_id=p_request_id;
 if found then
  if v_existing.payload_hash<>v_hash then raise exception 'registration request conflict' using errcode='23505'; end if;
  return private.individual_registration_graph(v_existing.student_id);
 end if;
 v_student_id:=public.admin_create_student(p_name,p_grade,p_school,p_status,p_is_test_data,p_guardian_name,p_guardian_phone,p_registered_on,p_note);
 v_saved:=public.admin_save_individual_recurring_schedule(p_request_id,v_student_id,0,p_schedule_mode,p_schedule_effective_from,p_schedule_effective_to,p_schedule_slots);
 v_response:=private.individual_registration_graph(v_student_id);
 insert into public.individual_registration_requests(request_id,payload_hash,student_id,response) values(p_request_id,v_hash,v_student_id,v_response);
 return v_response;
end $$;

create function public.admin_reconcile_individual_registration(p_request_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_student_id uuid;
begin
 if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
 select student_id into v_student_id from public.individual_registration_requests where request_id=p_request_id;
 if not found then return null; end if;
 return private.individual_registration_graph(v_student_id);
end $$;

-- Extend the existing tick, preserving legacy group generation.
create or replace function private.generate_scheduled_sessions(p_now timestamptz)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_today date:=(p_now at time zone 'Asia/Seoul')::date; v_sessions int:=0; v_added int; v_records int;
begin
 if p_now is null then raise exception 'tick time required' using errcode='22023'; end if;
 if private.trusted_actor() is distinct from 'system' then raise exception 'system actor required' using errcode='42501'; end if;
 insert into public.class_sessions(class_group_id,starts_at,ends_at,capacity,late_after_minutes,missing_after_minutes,schedule_id,session_date)
 select c.class_group_id,(d.on_date+c.local_start_time) at time zone 'Asia/Seoul',((d.on_date+c.local_start_time) at time zone 'Asia/Seoul')+make_interval(mins=>c.duration_minutes),
  c.capacity,c.late_after_minutes,c.missing_after_minutes,c.id,d.on_date
 from (values(v_today),(v_today+1))d(on_date) join public.class_schedules c on c.active and c.iso_weekday=extract(isodow from d.on_date)
  and c.effective_from<=d.on_date and (c.effective_to is null or d.on_date<=c.effective_to)
 join public.class_groups g on g.id=c.class_group_id and g.is_active order by d.on_date,c.local_start_time,c.id on conflict do nothing;
 get diagnostics v_sessions=row_count;
 insert into public.class_sessions(class_group_id,individual_student_id,starts_at,ends_at,capacity,late_after_minutes,missing_after_minutes,individual_schedule_slot_id,session_date)
 select null,s.student_id,(d.on_date+sl.start_time) at time zone 'Asia/Seoul',((d.on_date+sl.start_time) at time zone 'Asia/Seoul')+make_interval(mins=>sl.duration_minutes),
  1,15,15,sl.id,d.on_date
 from (values(v_today),(v_today+1))d(on_date) join public.individual_recurring_schedule_slots sl on sl.weekday=extract(isodow from d.on_date)
 join public.individual_recurring_schedules s on s.id=sl.schedule_id and s.active and s.effective_from<=d.on_date and (s.effective_to is null or d.on_date<=s.effective_to)
 join public.students st on st.id=s.student_id and st.status in ('active','returning') order by d.on_date,sl.start_time,sl.id on conflict do nothing;
 get diagnostics v_added=row_count; v_sessions:=v_sessions+v_added;
 insert into public.attendance_records(student_id,scheduled_at,status,class_session_id)
 select coalesce(e.student_id,cs.individual_student_id),cs.starts_at,'scheduled',cs.id
 from public.class_sessions cs left join public.enrollments e on cs.schedule_id is not null and e.class_group_id=cs.class_group_id and e.status='active'
  and e.enrolled_on<=cs.session_date and (e.ended_on is null or e.ended_on>=cs.session_date)
 join public.students st on st.id=coalesce(e.student_id,cs.individual_student_id) and st.status in ('active','returning')
 where (cs.schedule_id is not null or cs.individual_schedule_slot_id is not null) and cs.session_date in(v_today,v_today+1)
  and cs.status='scheduled' and cs.ends_at>p_now order by cs.starts_at,coalesce(e.student_id,cs.individual_student_id) on conflict do nothing;
 get diagnostics v_records=row_count;
 return jsonb_build_object('sessions_created',v_sessions,'records_created',v_records,'days',jsonb_build_array(v_today,v_today+1));
end $$;

revoke all on function private.individual_recurring_json(uuid), private.individual_registration_graph(uuid),
 private.individual_recurring_overlap_exists() from public,anon,authenticated,service_role;
revoke all on function public.admin_get_individual_recurring_schedule(uuid),
 public.admin_save_individual_recurring_schedule(uuid,uuid,integer,text,date,date,jsonb),
 public.admin_register_student_with_individual_schedule(uuid,text,text,text,text,boolean,text,text,date,text,text,date,date,jsonb),
 public.admin_reconcile_individual_registration(uuid)
 from public,anon,authenticated,service_role;
grant execute on function public.admin_get_individual_recurring_schedule(uuid),
 public.admin_save_individual_recurring_schedule(uuid,uuid,integer,text,date,date,jsonb),
 public.admin_register_student_with_individual_schedule(uuid,text,text,text,text,boolean,text,text,date,text,text,date,date,jsonb),
 public.admin_reconcile_individual_registration(uuid)
 to authenticated;
