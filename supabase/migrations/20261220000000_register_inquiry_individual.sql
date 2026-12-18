-- Register a consulted inquiry as an individual (no class group) student in ONE transaction:
-- student + primary guardian + active individual recurring schedule taken from the inquiry's
-- learning-time candidate, then the inquiry is closed as enrolled and the candidate's tentative
-- seats are released. Messages are never sent. The class-enrollment path (admin_convert_admission)
-- is unchanged.

-- Individual registration has no enrollment row: enrolled still requires a converted student and
-- conversion time; an enrollment reference is only allowed on an enrolled inquiry.
do $$
declare v_name text;
begin
  for v_name in
    select c.conname from pg_constraint c
    where c.conrelid='public.admission_inquiries'::regclass and c.contype='c'
      and pg_get_constraintdef(c.oid) ilike '%converted_enrollment_id%' and pg_get_constraintdef(c.oid) ilike '%state%enrolled%'
  loop
    execute format('alter table public.admission_inquiries drop constraint %I', v_name);
  end loop;
end $$;
alter table public.admission_inquiries add constraint admission_inquiries_enrollment_requires_enrolled
  check (converted_enrollment_id is null or state = 'enrolled');

create function public.admin_register_inquiry_individual(
  p_request_id uuid, p_inquiry_id uuid, p_expected_revision integer, p_expected_assignment_revision integer,
  p_confirm_new_student boolean, p_registered_on date)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_row public.admission_inquiries; v_assignment public.schedule_assignments; v_slots jsonb;
  v_on date := coalesce(p_registered_on, private.kst_today()); v_registered jsonb; v_student uuid;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode='42501'; end if;
  if p_request_id is null or p_inquiry_id is null or p_expected_revision is null or p_expected_assignment_revision is null then
    raise exception 'invalid admission request' using errcode='22023'; end if;
  if v_on < private.kst_today()-31 or v_on > private.kst_today()+90 then
    raise exception 'invalid registration date' using errcode='22023'; end if;
  -- Same lock order as every schedule writer: global capacity lock, then the inquiry row.
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('we-math:schedule-capacity',0)) then
    raise exception 'schedule capacity busy; retry' using errcode='40001'; end if;
  select * into v_row from public.admission_inquiries where id=p_inquiry_id for update;
  if not found then raise exception 'admission state changed' using errcode='40001'; end if;
  -- A retried registration of the same request returns the committed result.
  if v_row.state='enrolled' then
    if v_row.converted_student_id is not null
       and exists(select 1 from public.individual_registration_requests r where r.request_id=p_request_id and r.student_id=v_row.converted_student_id) then
      return jsonb_build_object('result','already_registered','inquiry_id',v_row.id,'student_id',v_row.converted_student_id,
        'schedule',(private.individual_registration_graph(v_row.converted_student_id))->'schedule');
    end if;
    raise exception 'admission state changed' using errcode='40001';
  end if;
  -- A request id that already registered a student belongs to that registration only.
  if exists(select 1 from public.individual_registration_requests r where r.request_id=p_request_id) then
    raise exception 'admission request conflict' using errcode='23505'; end if;
  if v_row.revision<>p_expected_revision then raise exception 'admission state changed' using errcode='40001'; end if;
  if v_row.state not in ('consult_scheduled','consulted','decision_pending') then
    raise exception 'admission not ready for enrollment' using errcode='22023'; end if;
  select * into v_assignment from public.schedule_assignments where inquiry_id=p_inquiry_id for update;
  if not found or v_assignment.status not in ('consulting','trial','confirmed') then
    raise exception 'learning time assignment required' using errcode='22023'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('weekday',s.weekday,'start_time',to_char(s.start_time,'HH24:MI')) order by s.weekday),'[]'::jsonb)
    into v_slots from public.schedule_assignment_slots s where s.assignment_id=v_assignment.id;
  if jsonb_array_length(v_slots)<>3 then raise exception 'learning time assignment required' using errcode='22023'; end if;
  -- The admin confirmed exactly this candidate; a later edit must be reviewed again.
  if v_assignment.revision<>p_expected_assignment_revision then raise exception 'schedule assignment changed' using errcode='40001'; end if;
  -- Never silently duplicate a student: a guardian phone already on a student needs an explicit confirmation.
  if not coalesce(p_confirm_new_student,false) and exists(select 1 from public.guardians g where g.phone=v_row.guardian_phone) then
    raise exception 'possible duplicate student' using errcode='22023'; end if;
  -- Release the candidate's tentative seats first so the student's own schedule is never counted
  -- twice; any later failure rolls this back with the rest of the transaction.
  update public.schedule_assignments set status='ended',revision=revision+1,updated_by=auth.uid(),updated_at=now() where id=v_assignment.id;
  -- The counselor's free-text inquiry note is not copied onto the student.
  v_registered:=public.admin_register_student_with_individual_schedule(p_request_id,v_row.student_name,v_row.grade,'','active',false,
    v_row.guardian_name,v_row.guardian_phone,v_on,'',v_assignment.mode,v_on,null,v_slots);
  v_student:=(v_registered->>'student_id')::uuid;
  update public.admission_inquiries set state='enrolled',converted_student_id=v_student,converted_at=now(),converted_by=auth.uid()
    where id=p_inquiry_id;
  return jsonb_build_object('result','registered','inquiry_id',p_inquiry_id,'student_id',v_student,'schedule',v_registered->'schedule');
end $$;

revoke all on function public.admin_register_inquiry_individual(uuid,uuid,integer,integer,boolean,date) from public,anon,authenticated,service_role;
grant execute on function public.admin_register_inquiry_individual(uuid,uuid,integer,integer,boolean,date) to authenticated;
