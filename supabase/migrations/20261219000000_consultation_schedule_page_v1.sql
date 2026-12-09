-- 상담용 시간표 (consultation-only page). Additive.
-- The consultation candidate IS the existing planner record public.schedule_assignments with status
-- 'consulting'. It already counts as tentative in private.schedule_occupancy_sources() and drops out
-- when the inquiry converts, so no second capacity source exists. This migration adds only:
--   * consultation_schedule_view_v1  — coarse per-cell availability (open/few/full, the target's own
--     candidate excluded) + the target's own candidate. No names, contacts, grades, notes, statuses,
--     ids, counts or mix labels.
--   * consultation_save_candidate_v1 — narrow write of mode + start times into a tentative candidate.
--     Never touches students, guardians, enrollments, class groups, recurring schedules, sessions or
--     attendance.
-- Eligibility: consult_scheduled, consulted, decision_pending (not converted).

-- A consultation candidate ('consulting') has not had its course mix reviewed yet; only operator
-- trial/confirmed decisions require the review (admin_save_schedule_assignment keeps requiring it).
do $$
declare v_name text;
begin
  select conname into v_name from pg_constraint
   where conrelid='public.schedule_assignments'::regclass and contype='c'
     and pg_get_constraintdef(oid) like '%mix_reviewed%';
  if v_name is null then raise exception 'schedule_assignments mix review constraint not found'; end if;
  execute format('alter table public.schedule_assignments drop constraint %I', v_name);
end $$;
alter table public.schedule_assignments add constraint schedule_assignments_mix_review_check
  check (status in ('consulting','paused','ended') or mix_reviewed);

-- ── slot audit ─────────────────────────────────────────────────────────────────
-- Every slot insert/delete of a planner record: weekday and times only, never inquiry text.
-- The existing schedule_assignment_audit records revision/mode/status but not slots.
create table public.schedule_assignment_slot_audit (
  id bigint generated always as identity primary key,
  assignment_id uuid not null,
  action text not null check (action in ('INSERT','DELETE')),
  weekday smallint not null,
  start_time time not null,
  end_time time not null,
  actor_id uuid not null references public.profiles(id) on delete restrict,
  occurred_at timestamptz not null default now()
);
alter table public.schedule_assignment_slot_audit enable row level security;
create policy "admins read schedule slot audit" on public.schedule_assignment_slot_audit for select to authenticated using (public.is_admin());
revoke all on table public.schedule_assignment_slot_audit from public, anon, authenticated, service_role;
grant select on table public.schedule_assignment_slot_audit to authenticated;
revoke all on sequence public.schedule_assignment_slot_audit_id_seq from public, anon, authenticated, service_role;
create trigger reject_schedule_slot_audit_change before update or delete on public.schedule_assignment_slot_audit
for each row execute function public.reject_schedule_audit_change();

create function private.audit_schedule_assignment_slot()
returns trigger language plpgsql security definer set search_path='' as $$
declare v public.schedule_assignment_slots;
begin
  if tg_op='DELETE' then v:=old; else v:=new; end if;
  insert into public.schedule_assignment_slot_audit(assignment_id,action,weekday,start_time,end_time,actor_id)
  values(v.assignment_id,tg_op,v.weekday,v.start_time,v.end_time,auth.uid());
  return null;
end $$;
create trigger audit_schedule_assignment_slot after insert or delete on public.schedule_assignment_slots
for each row execute function private.audit_schedule_assignment_slot();

-- Typed request → assignment identity. The generic request ledger's JSON is historical evidence only;
-- this binding prevents a deleted/recreated same-revision candidate from satisfying an old replay.
create table public.consultation_candidate_request_bindings (
  request_id uuid primary key references public.schedule_assignment_requests(request_id) on delete restrict,
  assignment_id uuid not null references public.schedule_assignments(id) on delete restrict
);
alter table public.consultation_candidate_request_bindings enable row level security;
revoke all on table public.consultation_candidate_request_bindings from public, anon, authenticated, service_role;

-- ── lifecycle ──────────────────────────────────────────────────────────────────
-- An inquiry that leaves the consultation states for new/contacted/closed releases every seat its
-- planner record held, in the transition's own transaction (admission_inquiries writes already take
-- the global capacity lock). Enrolment is untouched: the legacy conversion stays as is, and a
-- converted inquiry already drops out of private.schedule_occupancy_sources().
create function private.schedule_assignment_inquiry_lifecycle()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  update public.schedule_assignments set status='ended',revision=revision+1,updated_by=auth.uid(),updated_at=now()
    where inquiry_id=new.id and status in ('consulting','trial','confirmed');
  return null;
end $$;
create trigger schedule_assignment_inquiry_lifecycle after update of state on public.admission_inquiries
for each row when (old.state is distinct from new.state and new.state in ('new','contacted','closed'))
execute function private.schedule_assignment_inquiry_lifecycle();

-- The operator selector also lists first-consultation inquiries so the consultation page can be
-- opened for them. admin_save_schedule_assignment still accepts only consulted/decision_pending.
create or replace function public.admin_schedule_planner()
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
  return jsonb_build_object(
    'inquiries',coalesce((select jsonb_agg(jsonb_build_object('id',i.id,'student_name',i.student_name,'grade',i.grade,'state',i.state,'converted_student_id',i.converted_student_id) order by i.updated_at desc)
      from public.admission_inquiries i where i.state in ('consult_scheduled','consulted','decision_pending')),'[]'::jsonb),
    'students',coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'grade',s.grade,'schedule',private.individual_recurring_json(s.id)) order by s.name,s.id)
      from public.students s where s.status in ('active','returning')),'[]'::jsonb),
    'assignments',coalesce((select jsonb_agg(to_jsonb(a) || jsonb_build_object('slots',coalesce((select jsonb_agg(jsonb_build_object('weekday',s.weekday,'start_time',to_char(s.start_time,'HH24:MI'),'end_time',to_char(s.end_time,'HH24:MI')) order by s.weekday) from public.schedule_assignment_slots s where s.assignment_id=a.id),'[]'::jsonb)) order by a.updated_at desc) from public.schedule_assignments a),'[]'::jsonb),
    'occupancy',private.schedule_occupancy_json(), 'capacity',6);
end $$;

-- ── consultation reads ─────────────────────────────────────────────────────────
create function private.consultation_target_ok(p_inquiry_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.admission_inquiries i where i.id=p_inquiry_id
    and i.state in ('consult_scheduled','consulted','decision_pending') and i.converted_student_id is null)
$$;

-- The candidate as the consultation surface may see it: revision, mode, slots and two booleans.
-- editable: a live consultation candidate, or a released (ended) one that a re-scheduled consultation
-- may reuse. Operator decisions (trial/confirmed/paused) are read-only here.
create function private.consultation_candidate_json(p_inquiry_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('revision',a.revision,'mode',a.mode,
    'editable',a.status in ('consulting','ended'),
    'counted',a.status in ('consulting','trial','confirmed') and i.converted_student_id is null,
    'slots',coalesce((select jsonb_agg(jsonb_build_object('weekday',s.weekday,'start_time',to_char(s.start_time,'HH24:MI'),
      'end_time',to_char(s.end_time,'HH24:MI')) order by s.weekday)
      from public.schedule_assignment_slots s where s.assignment_id=a.id),'[]'::jsonb))
  from public.schedule_assignments a join public.admission_inquiries i on i.id=a.inquiry_id
  where a.inquiry_id=p_inquiry_id
$$;

-- Coarse availability of the canonical planner grid (same sources, same today window as
-- private.schedule_occupancy_json), with the target's own planner record excluded so a student is
-- never counted against themselves. Exact counts never leave the database.
create function private.consultation_cells_json(p_inquiry_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
with own as (
  select coalesce((select 'assignment:'||a.id::text from public.schedule_assignments a where a.inquiry_id=p_inquiry_id),'') as key
), grid as (
  select d::smallint weekday, t::time start_time, (t+interval '30 minutes')::time end_time
  from generate_series(1,6) d
  cross join lateral generate_series(
    case when d=6 then timestamp '2000-01-01 11:00' else timestamp '2000-01-01 15:00' end,
    case when d=6 then timestamp '2000-01-01 19:30' else timestamp '2000-01-01 21:30' end,
    interval '30 minutes') t
), totals as (
  select g.weekday,g.start_time,count(s.source_key)::int n
  from grid g left join (select x.* from private.schedule_occupancy_sources() x, own where x.source_key<>own.key) s
    on s.weekday=g.weekday and s.start_time<g.end_time and s.end_time>g.start_time
    and s.occupancy_status in ('consulting','trial','confirmed')
    and s.effective_from<=private.kst_today() and s.effective_to>=private.kst_today()
  group by g.weekday,g.start_time
)
select coalesce(jsonb_agg(jsonb_build_object('weekday',x.weekday,'start_time',to_char(x.start_time,'HH24:MI'),
  'availability',case when x.n>=6 then 'full' when 6-x.n<=2 then 'few' else 'open' end)
  order by x.weekday,x.start_time),'[]'::jsonb)
from totals x
$$;

create function public.consultation_schedule_view_v1(p_inquiry_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
  if p_inquiry_id is null or not private.consultation_target_ok(p_inquiry_id) then
    raise exception 'consultation target unavailable' using errcode='22023';
  end if;
  return jsonb_build_object('version','consultation_schedule_view.v1',
    'cells',private.consultation_cells_json(p_inquiry_id),
    'candidate',private.consultation_candidate_json(p_inquiry_id));
end $$;

-- Exact slot shape: a JSON array of objects with exactly {weekday: integer 1..6, start_time: 'HH:MM'}.
create function private.consultation_slots_shape_ok(p_slots jsonb)
returns boolean language sql immutable security definer set search_path='' as $$
  select p_slots is not null and jsonb_typeof(p_slots)='array' and not exists(
    select 1 from jsonb_array_elements(p_slots) x
    where case when jsonb_typeof(x)<>'object' then true else
      (select array_agg(k order by k) from jsonb_object_keys(x) k) is distinct from array['start_time','weekday']
      or jsonb_typeof(x->'weekday') is distinct from 'number' or (x->>'weekday') !~ '^[1-6]$'
      or jsonb_typeof(x->'start_time') is distinct from 'string' or (x->>'start_time') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
    end)
$$;

create function public.consultation_save_candidate_v1(p_request_id uuid,p_inquiry_id uuid,p_expected_revision integer,p_mode text,p_slots jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_hash text; v_existing record; v_replay boolean:=false; v_bound_id uuid;
  v_old public.schedule_assignments; v_id uuid;
  v_slot jsonb; v_weekday int; v_start time; v_duration int; v_response jsonb;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
  if p_request_id is null or p_inquiry_id is null or p_expected_revision is null or p_expected_revision<0
     or p_mode is null or p_mode not in ('basic','intensive') or not private.consultation_slots_shape_ok(p_slots)
  then raise exception 'invalid consultation candidate' using errcode='22023'; end if;
  if p_mode='basic' and (jsonb_array_length(p_slots)<>3
      or exists(select 1 from jsonb_array_elements(p_slots) x where (x->>'weekday')::int not between 1 and 5)) then
    raise exception 'basic mode requires exactly 3 weekdays' using errcode='22023';
  end if;
  if p_mode='intensive' and (jsonb_array_length(p_slots)<>3
      or (select count(*) from jsonb_array_elements(p_slots) x where (x->>'weekday')::int between 1 and 5)<>2
      or (select count(*) from jsonb_array_elements(p_slots) x where (x->>'weekday')::int=6)<>1) then
    raise exception 'intensive mode requires 2 weekdays and Saturday' using errcode='22023';
  end if;
  if (select count(distinct (x->>'weekday')::int) from jsonb_array_elements(p_slots) x)<>3 then
    raise exception 'duplicate schedule weekday' using errcode='22023';
  end if;
  for v_slot in select value from jsonb_array_elements(p_slots) loop
    v_weekday:=(v_slot->>'weekday')::int; v_start:=(v_slot->>'start_time')::time;
    if extract(minute from v_start) not in (0,30) then raise exception '30-minute starts required' using errcode='22023'; end if;
    v_duration:=case when p_mode='intensive' and v_weekday=6 then 180 else 120 end;
    if (v_weekday between 1 and 5 and (v_start<time '15:00' or v_start+make_interval(mins=>v_duration)>time '22:00'))
      or (v_weekday=6 and (v_start<time '11:00' or v_start+make_interval(mins=>v_duration)>time '20:00')) then
      raise exception 'slot outside operating hours' using errcode='22023';
    end if;
  end loop;
  v_hash:=encode(sha256(convert_to(jsonb_build_object('kind','consultation_candidate.v1','inquiry',p_inquiry_id,
    'expected',p_expected_revision,'mode',p_mode,'slots',p_slots)::text,'UTF8')),'hex');
  -- Same global serialization boundary as every canonical occupancy writer; fail fast, never wait.
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:schedule-capacity',0)) then
    raise exception 'schedule capacity busy; retry' using errcode='40001';
  end if;
  select payload_hash,response into v_existing from public.schedule_assignment_requests where request_id=p_request_id;
  if found then
    if v_existing.payload_hash<>v_hash then raise exception 'consultation request conflict' using errcode='23505'; end if;
    v_replay:=true;
    select assignment_id into v_bound_id from public.consultation_candidate_request_bindings where request_id=p_request_id;
    if not found then raise exception 'consultation candidate changed' using errcode='40001'; end if;
  end if;
  perform 1 from public.admission_inquiries where id=p_inquiry_id
    and state in ('consult_scheduled','consulted','decision_pending') and converted_student_id is null for update;
  if not found then raise exception 'consultation target unavailable' using errcode='22023'; end if;
  select * into v_old from public.schedule_assignments where inquiry_id=p_inquiry_id for update;
  if found then
    -- A request-ledger row proves only that an earlier mutation committed. Replays still prove the
    -- current canonical target and candidate: a closed/released/replaced row must never return the
    -- historical stored "saved" envelope as if it were current truth.
    if v_replay then
      if v_old.id<>v_bound_id or v_old.status<>'consulting' or v_old.revision<>p_expected_revision+1 then
        raise exception 'consultation candidate changed' using errcode='40001';
      end if;
      return jsonb_build_object('version','consultation_schedule_view.v1','result','saved',
        'candidate',private.consultation_candidate_json(p_inquiry_id));
    end if;
    if v_old.status not in ('consulting','ended') then raise exception 'candidate not editable' using errcode='22023'; end if;
    if v_old.revision<>p_expected_revision then raise exception 'consultation candidate changed' using errcode='40001'; end if;
    -- A released (ended) candidate of a re-scheduled consultation becomes a live candidate again.
    update public.schedule_assignments set status='consulting',mode=p_mode,mix_reviewed=false,revision=revision+1,
      updated_by=auth.uid(),updated_at=now() where id=v_old.id returning id into v_id;
    delete from public.schedule_assignment_slots where assignment_id=v_id;
  else
    if v_replay then raise exception 'consultation candidate changed' using errcode='40001'; end if;
    if p_expected_revision<>0 then raise exception 'consultation candidate changed' using errcode='40001'; end if;
    insert into public.schedule_assignments(inquiry_id,course_title,unit_title,mode,status,mix_reviewed,created_by,updated_by)
      values(p_inquiry_id,'상담 후보','상담 후 결정',p_mode,'consulting',false,auth.uid(),auth.uid()) returning id into v_id;
  end if;
  insert into public.schedule_assignment_slots(assignment_id,weekday,start_time,end_time)
    select v_id,(x->>'weekday')::smallint,(x->>'start_time')::time,
      ((x->>'start_time')::time+make_interval(mins=>case when p_mode='intensive' and (x->>'weekday')::int=6 then 180 else 120 end))::time
    from jsonb_array_elements(p_slots) x;
  -- The server, not the page's coarse availability, is the capacity authority.
  if private.schedule_capacity_exceeded() then raise exception 'schedule capacity exceeded' using errcode='23514'; end if;
  v_response:=jsonb_build_object('version','consultation_schedule_view.v1','result','saved',
    'candidate',private.consultation_candidate_json(p_inquiry_id));
  insert into public.schedule_assignment_requests(request_id,payload_hash,response) values(p_request_id,v_hash,v_response);
  insert into public.consultation_candidate_request_bindings(request_id,assignment_id) values(p_request_id,v_id);
  return v_response;
end $$;

revoke all on function private.audit_schedule_assignment_slot(), private.schedule_assignment_inquiry_lifecycle(),
  private.consultation_target_ok(uuid), private.consultation_candidate_json(uuid),
  private.consultation_cells_json(uuid), private.consultation_slots_shape_ok(jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.consultation_schedule_view_v1(uuid), public.consultation_save_candidate_v1(uuid,uuid,integer,text,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.consultation_schedule_view_v1(uuid), public.consultation_save_candidate_v1(uuid,uuid,integer,text,jsonb)
  to authenticated;
