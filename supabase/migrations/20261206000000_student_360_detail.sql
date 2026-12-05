-- Phase 2 학생 360도 통합 상세: read-only, admin-only aggregate over existing operational records.
-- Repository-only until the production migration gate is approved. Additive: two public RPCs and
-- private helpers. No tables, no rows, no backfill, no change to any existing object or grant.
--
--   * public.admin_student_360(p_student_id): one student's current picture — basic info, primary
--     guardian, account-link state, every enrollment with its class group's full weekly timetable
--     (active and ended slots), per-section totals, a few "now" indicators, and an explicit
--     not_connected marker for scores and payments (no source table exists; nothing is invented).
--   * public.admin_student_360_history(p_student_id, p_section, p_before_at, p_before_id, p_limit):
--     one history section per call, newest first, keyset-paged on (sort timestamp, id) with the
--     section total, has_more and an opaque next cursor. Page size defaults to 20, is capped at 50.
--     Sections: attendance (+ makeup plan), sessions (check-in/checkout/latest intervention),
--     plans (daily learning plans), assignments (+ submissions/redo), questions, admissions
--     (+ state history from operations_audit), messages (parent-message outbox status).
--
-- Identity: public.students.id is not public.profiles.id. Operational rows are keyed by
-- students.id. Learning-era rows (assignments/submissions/feedback/questions) are keyed by the
-- login profile and are reached ONLY through students.account_profile_id; when it is NULL those
-- sections report available=false/account_not_linked. Nothing is matched by name or phone.
-- Consultation history is the admissions ledger rows whose converted_student_id is this student.
--
-- Security: SECURITY DEFINER with search_path='' and an explicit auth.uid()+public.is_admin()
-- check; every object fully qualified; EXECUTE for authenticated only. Free text is never
-- returned: no student/attendance/makeup/plan notes, internal notes, intervention blocked notes,
-- absence reasons, assignment descriptions, submission/feedback/question/answer bodies, message
-- bodies, recipient phones (full or last4), follow-up notes, admission note/intake/guardian phone.
-- Reads write no audit rows.

create function private.student_360_student(p_student_id uuid)
returns public.students
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_student public.students;
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'admin required' using errcode = '42501';
  end if;
  if p_student_id is null then
    raise exception 'invalid student' using errcode = '22023';
  end if;
  select * into v_student from public.students where id = p_student_id;
  if not found then
    raise exception 'student not found' using errcode = 'P0002';
  end if;
  return v_student;
end;
$$;

-- Section totals. NULL means "no source for this student" (learning rows without an account link).
create function private.student_360_total(p_student public.students, p_section text)
returns integer
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  case p_section
    when 'attendance' then
      return (select count(*) from public.attendance_records r where r.student_id = p_student.id);
    when 'sessions' then
      return (select count(*) from public.session_checkins c where c.student_id = p_student.id);
    when 'plans' then
      return (select count(*) from public.daily_learning_plans p where p.student_id = p_student.id);
    when 'admissions' then
      return (select count(*) from public.admission_inquiries i where i.converted_student_id = p_student.id);
    when 'messages' then
      return (select count(*) from public.parent_messages m where m.student_id = p_student.id);
    when 'assignments' then
      if p_student.account_profile_id is null then return null; end if;
      return (select count(*) from public.assignments a where a.student_id = p_student.account_profile_id);
    when 'questions' then
      if p_student.account_profile_id is null then return null; end if;
      return (select count(*) from public.questions q where q.student_id = p_student.account_profile_id);
    else
      raise exception 'invalid section' using errcode = '22023';
  end case;
end;
$$;

create function private.student_360_schedule_label(p_schedule_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'schedule_id', sc.id, 'course_name', c.name, 'class_group_name', g.name,
    'iso_weekday', sc.iso_weekday, 'local_start_time', left(sc.local_start_time::text, 5), 'duration_minutes', sc.duration_minutes
  )
  from public.class_schedules sc
  join public.class_groups g on g.id = sc.class_group_id
  join public.courses c on c.id = g.course_id
  where sc.id = p_schedule_id
$$;

-- Latest submission of an assignment, for the same login profile only.
create function private.student_360_latest_submission(p_assignment_id uuid, p_profile_id uuid)
returns public.submissions
language sql
stable
security definer
set search_path = ''
as $$
  select s.* from public.submissions s
  where s.assignment_id = p_assignment_id and s.student_id = p_profile_id
  order by s.attempt_no desc, s.id desc
  limit 1
$$;

create function public.admin_student_360(p_student_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_student public.students := private.student_360_student(p_student_id);
  v_profile uuid := v_student.account_profile_id;
begin
  return jsonb_build_object(
    'student', jsonb_build_object(
      'id', v_student.id, 'name', v_student.name, 'grade', v_student.grade, 'school', v_student.school,
      'status', v_student.status, 'is_test_data', v_student.is_test_data, 'registered_on', v_student.registered_on,
      'created_at', v_student.created_at, 'updated_at', v_student.updated_at
    ),
    'guardian', (
      select jsonb_build_object('name', gu.name, 'phone', gu.phone)
      from public.guardians gu where gu.student_id = v_student.id
      order by gu.is_primary desc, gu.created_at, gu.id limit 1
    ),
    'account', jsonb_build_object(
      'linked', v_profile is not null,
      'suspended', coalesce((select pr.suspended_at is not null from public.profiles pr where pr.id = v_profile), false)
    ),
    'enrollments_total', (select count(*) from public.enrollments e where e.student_id = v_student.id),
    'enrollments', coalesce((
      select jsonb_agg(x.item order by x.active desc, x.enrolled_on desc, x.id desc)
      from (
        select e.id, e.status = 'active' as active, e.enrolled_on,
          jsonb_build_object(
            'id', e.id, 'status', e.status, 'enrolled_on', e.enrolled_on, 'ended_on', e.ended_on,
            'course', jsonb_build_object('id', c.id, 'name', c.name, 'level', c.level, 'is_active', c.is_active),
            'class_group', case when g.id is null then null else jsonb_build_object('id', g.id, 'name', g.name, 'is_active', g.is_active) end,
            'schedules', coalesce((
              select jsonb_agg(jsonb_build_object(
                'schedule_id', sc.id, 'iso_weekday', sc.iso_weekday, 'local_start_time', left(sc.local_start_time::text, 5),
                'duration_minutes', sc.duration_minutes, 'capacity', sc.capacity,
                'effective_from', sc.effective_from, 'effective_to', sc.effective_to, 'active', sc.active
              ) order by sc.active desc, sc.iso_weekday, sc.local_start_time, sc.effective_from, sc.id)
              from public.class_schedules sc where g.id is not null and sc.class_group_id = g.id
            ), '[]'::jsonb)
          ) as item
        from public.enrollments e
        join public.courses c on c.id = e.course_id
        left join public.class_groups g on g.id = e.class_group_id
        where e.student_id = v_student.id
        order by (e.status = 'active') desc, e.enrolled_on desc, e.id desc
        limit 100
      ) x
    ), '[]'::jsonb),
    'counts', jsonb_build_object(
      'attendance', private.student_360_total(v_student, 'attendance'),
      'sessions', private.student_360_total(v_student, 'sessions'),
      'plans', private.student_360_total(v_student, 'plans'),
      'assignments', private.student_360_total(v_student, 'assignments'),
      'questions', private.student_360_total(v_student, 'questions'),
      'admissions', private.student_360_total(v_student, 'admissions'),
      'messages', private.student_360_total(v_student, 'messages')
    ),
    'current', jsonb_build_object(
      'next_class', (
        select jsonb_build_object('attendance_id', r.id, 'scheduled_at', r.scheduled_at, 'status', r.status, 'class_group_name', g.name)
        from public.attendance_records r
        left join public.class_sessions cs on cs.id = r.class_session_id
        left join public.class_groups g on g.id = cs.class_group_id
        where r.student_id = v_student.id and r.status = 'scheduled' and r.scheduled_at >= now()
        order by r.scheduled_at, r.id limit 1
      ),
      'planned_makeups', (
        select count(*) from public.makeup_plans m join public.attendance_records r on r.id = m.attendance_id
        where r.student_id = v_student.id and m.status = 'planned'
      ),
      'open_questions', case when v_profile is null then null else (
        select count(*) from public.questions q where q.student_id = v_profile and q.status = 'open'
      ) end,
      'redo_pending', case when v_profile is null then null else (
        select count(*) from public.assignments a
        where a.student_id = v_profile and (private.student_360_latest_submission(a.id, v_profile)).status = 'needs_revision'
      ) end,
      'failed_messages', (
        select count(*) from public.parent_messages m where m.student_id = v_student.id and m.status = 'failed'
      )
    ),
    'sources', jsonb_build_object('scores', 'not_connected', 'payments', 'not_connected')
  );
end;
$$;

create function public.admin_student_360_history(
  p_student_id uuid,
  p_section text,
  p_before_at timestamptz default null,
  p_before_id uuid default null,
  p_limit integer default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_student public.students := private.student_360_student(p_student_id);
  v_profile uuid := v_student.account_profile_id;
  v_limit integer;
  v_total integer;
  v_rows jsonb;
  v_has_more boolean;
  v_last jsonb;
begin
  if p_section is null or p_section not in ('attendance', 'sessions', 'plans', 'assignments', 'questions', 'admissions', 'messages') then
    raise exception 'invalid section' using errcode = '22023';
  end if;
  if (p_before_at is null) <> (p_before_id is null) then
    raise exception 'invalid cursor' using errcode = '22023';
  end if;
  if p_limit is not null and p_limit < 1 then
    raise exception 'invalid limit' using errcode = '22023';
  end if;
  v_limit := least(coalesce(p_limit, 20), 50);

  if p_section in ('assignments', 'questions') and v_profile is null then
    return jsonb_build_object('section', p_section, 'available', false, 'reason', 'account_not_linked',
      'total', null, 'limit', v_limit, 'items', '[]'::jsonb, 'has_more', false, 'next_cursor', null);
  end if;

  v_total := private.student_360_total(v_student, p_section);

  -- Each branch collects at most v_limit + 1 rows as {k, id, item}, newest first, strictly after the cursor.
  if p_section = 'attendance' then
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select r.scheduled_at as k, r.id, jsonb_build_object(
        'id', r.id, 'scheduled_at', r.scheduled_at, 'status', r.status,
        'checked_in_at', r.checked_in_at, 'checked_out_at', r.checked_out_at,
        'check_in_source', r.check_in_source, 'checkout_source', r.checkout_source,
        'guardian_contact_status', r.guardian_contact_status, 'has_absence_reason', r.absence_reason is not null,
        'class_group_name', g.name, 'class_session_status', cs.status,
        'makeup', case when m.id is null then null else jsonb_build_object(
          'id', m.id, 'status', m.status, 'scheduled_at', m.scheduled_at, 'completed_at', m.completed_at,
          'method', m.method, 'created_via', m.created_via) end
      ) as item
      from public.attendance_records r
      left join public.class_sessions cs on cs.id = r.class_session_id
      left join public.class_groups g on g.id = cs.class_group_id
      left join public.makeup_plans m on m.attendance_id = r.id
      where r.student_id = v_student.id
        and (p_before_at is null or (r.scheduled_at, r.id) < (p_before_at, p_before_id))
      order by r.scheduled_at desc, r.id desc
      limit v_limit + 1
    ) x;
  elsif p_section = 'sessions' then
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select c.submitted_at as k, c.id, jsonb_build_object(
        'id', c.id, 'lesson_date', c.lesson_date, 'submitted_at', c.submitted_at,
        'homework_status', c.homework_status, 'first_focus', c.first_focus, 'caution', c.caution,
        'plan_response', c.plan_response, 'problem_refs', c.problem_refs,
        'checkout', (
          select jsonb_build_object('goal_status', o.goal_status, 'redo_result', o.redo_result,
            'next_problem_refs', o.next_problem_refs, 'submitted_at', o.submitted_at)
          from public.session_checkouts o where o.checkin_id = c.id and o.student_id = v_student.id
        ),
        'intervention', (
          select jsonb_build_object('blocked_type', i.blocked_type, 'redo_result', i.redo_result,
            'actual_progress', i.actual_progress, 'next_first_action', i.next_first_action,
            'confirmed_homework', i.confirmed_homework, 'recorded_at', i.recorded_at)
          from public.session_interventions i where i.checkin_id = c.id and i.student_id = v_student.id
          order by i.recorded_at desc, i.id desc limit 1
        ),
        'intervention_count', (
          select count(*) from public.session_interventions i where i.checkin_id = c.id and i.student_id = v_student.id
        )
      ) as item
      from public.session_checkins c
      where c.student_id = v_student.id
        and (p_before_at is null or (c.submitted_at, c.id) < (p_before_at, p_before_id))
      order by c.submitted_at desc, c.id desc
      limit v_limit + 1
    ) x;
  elsif p_section = 'plans' then
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select p.created_at as k, p.id, jsonb_build_object(
        'id', p.id, 'plan_date', p.plan_date, 'source_revision', p.source_revision, 'status', p.status,
        'published_at', p.published_at, 'created_at', p.created_at,
        'item_count', (select count(*) from public.daily_learning_plan_items it where it.plan_id = p.id),
        'submitted_items', (select count(*) from public.daily_learning_plan_items it where it.plan_id = p.id and it.student_status = 'submitted'),
        'confirmed_items', (select count(*) from public.daily_learning_plan_items it where it.plan_id = p.id and it.teacher_status = 'confirmed'),
        'redo_items', (select count(*) from public.daily_learning_plan_items it where it.plan_id = p.id and it.item_type = 'redo')
      ) as item
      from public.daily_learning_plans p
      where p.student_id = v_student.id
        and (p_before_at is null or (p.created_at, p.id) < (p_before_at, p_before_id))
      order by p.created_at desc, p.id desc
      limit v_limit + 1
    ) x;
  elsif p_section = 'assignments' then
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select a.created_at as k, a.id, jsonb_build_object(
        'id', a.id, 'title', a.title, 'due_at', a.due_at, 'created_at', a.created_at,
        'attempts', (select count(*) from public.submissions s where s.assignment_id = a.id and s.student_id = v_profile),
        'latest', case when ls.id is null then null else jsonb_build_object(
          'attempt_no', ls.attempt_no, 'status', ls.status, 'submitted_at', ls.submitted_at, 'reviewed_at', ls.reviewed_at) end,
        'redo_required', case when ls.id is null then 0 else (
          select count(*) from public.feedback f join public.feedback_items fi on fi.feedback_id = f.id
          where f.submission_id = ls.id and fi.redo_required) end
      ) as item
      from public.assignments a
      left join lateral private.student_360_latest_submission(a.id, v_profile) ls on true
      where a.student_id = v_profile
        and (p_before_at is null or (a.created_at, a.id) < (p_before_at, p_before_id))
      order by a.created_at desc, a.id desc
      limit v_limit + 1
    ) x;
  elsif p_section = 'questions' then
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select q.created_at as k, q.id, jsonb_build_object(
        'id', q.id, 'category', q.category, 'status', q.status, 'created_at', q.created_at,
        'answered_at', q.answered_at, 'closed_at', q.closed_at,
        'assignment_title', (select a.title from public.assignments a where a.id = q.assignment_id and a.student_id = v_profile)
      ) as item
      from public.questions q
      where q.student_id = v_profile
        and (p_before_at is null or (q.created_at, q.id) < (p_before_at, p_before_id))
      order by q.created_at desc, q.id desc
      limit v_limit + 1
    ) x;
  elsif p_section = 'admissions' then
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select i.created_at as k, i.id, jsonb_build_object(
        'id', i.id, 'source', i.source, 'state', i.state, 'consult_at', i.consult_at,
        'created_at', i.created_at, 'converted_at', i.converted_at, 'converted_enrollment_id', i.converted_enrollment_id,
        'first_choice', private.student_360_schedule_label(i.first_choice_schedule_id),
        'second_choice', private.student_360_schedule_label(i.second_choice_schedule_id),
        'converted_schedule', private.student_360_schedule_label(i.converted_schedule_id),
        'history_total', (select count(*) from public.operations_audit au where au.entity = 'admission_inquiries' and au.entity_id = i.id),
        'history', coalesce((
          select jsonb_agg(h.item order by h.occurred_at, h.id)
          from (
            select au.occurred_at, au.id, jsonb_build_object(
              'action', au.action, 'from_state', au.before_data->>'state', 'to_state', au.after_data->>'state',
              'actor_kind', au.actor_kind, 'occurred_at', au.occurred_at) as item
            from public.operations_audit au
            where au.entity = 'admission_inquiries' and au.entity_id = i.id
            order by au.occurred_at desc, au.id desc
            limit 50
          ) h
        ), '[]'::jsonb)
      ) as item
      from public.admission_inquiries i
      where i.converted_student_id = v_student.id
        and (p_before_at is null or (i.created_at, i.id) < (p_before_at, p_before_id))
      order by i.created_at desc, i.id desc
      limit v_limit + 1
    ) x;
  else -- messages
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select m.created_at as k, m.id, jsonb_build_object(
        'id', m.id, 'message_type', m.message_type, 'status', m.status, 'dry_run', m.dry_run,
        'created_at', m.created_at, 'approved_at', m.approved_at, 'queued_at', m.queued_at, 'sent_at', m.sent_at,
        'delivered_at', m.delivered_at, 'failed_at', m.failed_at, 'failure_code', m.failure_code,
        'cancelled_at', m.cancelled_at, 'manual_followup_at', m.manual_followup_at,
        'attempts', (select count(*) from public.message_delivery_attempts da where da.message_id = m.id),
        'provider', (select da.provider from public.message_delivery_attempts da where da.message_id = m.id order by da.attempt_no desc limit 1)
      ) as item
      from public.parent_messages m
      where m.student_id = v_student.id
        and (p_before_at is null or (m.created_at, m.id) < (p_before_at, p_before_id))
      order by m.created_at desc, m.id desc
      limit v_limit + 1
    ) x;
  end if;

  v_has_more := jsonb_array_length(v_rows) > v_limit;
  if v_has_more then v_rows := v_rows - v_limit; end if;
  v_last := v_rows -> -1;
  return jsonb_build_object(
    'section', p_section, 'available', true, 'reason', null, 'total', v_total, 'limit', v_limit,
    'items', coalesce((select jsonb_agg(e.value->'item' order by e.ordinality) from jsonb_array_elements(v_rows) with ordinality e), '[]'::jsonb),
    'has_more', v_has_more,
    'next_cursor', case when v_has_more then jsonb_build_object('before_at', v_last->'k', 'before_id', v_last->'id') else null end
  );
end;
$$;

revoke all on function private.student_360_student(uuid) from public, anon, authenticated, service_role;
revoke all on function private.student_360_total(public.students, text) from public, anon, authenticated, service_role;
revoke all on function private.student_360_schedule_label(uuid) from public, anon, authenticated, service_role;
revoke all on function private.student_360_latest_submission(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.admin_student_360(uuid) from public, anon, authenticated, service_role;
revoke all on function public.admin_student_360_history(uuid, text, timestamptz, uuid, integer) from public, anon, authenticated, service_role;
grant execute on function public.admin_student_360(uuid) to authenticated;
grant execute on function public.admin_student_360_history(uuid, text, timestamptz, uuid, integer) to authenticated;
