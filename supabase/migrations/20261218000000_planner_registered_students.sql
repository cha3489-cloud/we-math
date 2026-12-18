-- Learning-time planner: (1) a consultation can be planned while it is scheduled/just held
-- (consult_scheduled counts), and (2) registered students (active/returning) are listed with their
-- current individual recurring schedule so an existing student's weekly time can be changed from the
-- same capacity grid. Student saves reuse admin_save_individual_recurring_schedule (revision CAS,
-- capacity lock, attendance-session reconciliation); nothing new writes student data here.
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

create or replace function public.admin_save_schedule_assignment(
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
  if not exists(select 1 from public.admission_inquiries where id=p_inquiry_id and state in ('consult_scheduled','consulted','decision_pending')) then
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


revoke all on function public.admin_schedule_planner(), public.admin_save_schedule_assignment(uuid,uuid,integer,text,text,text,text,boolean,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.admin_schedule_planner(), public.admin_save_schedule_assignment(uuid,uuid,integer,text,text,text,text,boolean,jsonb) to authenticated;
