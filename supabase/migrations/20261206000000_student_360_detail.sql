-- Phase 2 학생 360도 통합 상세: read-only, admin-only aggregate over existing operational records.
-- Repository-only until the production migration gate is approved. Additive: two public RPCs,
-- private helpers and PII-free supporting indexes. No tables, no rows, no backfill, no change to
-- any existing object or grant.
--
--   * public.admin_student_360(p_student_id): one student's current picture — basic info, primary
--     guardian, account-link state, the student's ACTIVE enrollments (up to 20) each with its class
--     group's full weekly timetable (active and ended slots), enrollment totals, per-section totals,
--     a few "now" indicators, and an explicit not_connected marker for scores and payments (no
--     source table exists; nothing is invented). Every enrollment (active or not) is reachable
--     through the paged 'enrollments' history section.
--   * public.admin_student_360_history(p_student_id, p_section, p_before_at, p_before_id, p_limit):
--     one history section per call, newest first, keyset-paged on (sort timestamp, id) with the
--     exact section total, has_more and an opaque next cursor. Page size defaults to 20, capped at
--     50. The cursor id is text: UUID sections accept only a canonical UUID, 'admission_events'
--     (operations_audit.id is bigint) only a positive bigint; anything else is 'invalid cursor'
--     before any cast, so no SQL cast error is exposed.
--     Sections (sort key):
--       attendance (scheduled_at; + makeup plan), sessions (submitted_at; check-in/checkout/latest
--       intervention as enums, counts and dates only), plans (created_at), enrollments (created_at;
--       + class group timetable), assignments (created_at; + latest attempt), submissions
--       (submitted_at; every attempt with review status/timestamps and redo-required count),
--       questions (created_at), admissions (created_at; + state-event total), admission_events
--       (occurred_at; every operations_audit STATE event of inquiries converted to this student —
--       see private.student_360_is_admission_state_event; non-state edits are excluded from the
--       page, the section total and each admission's history_total alike), messages (created_at;
--       parent-message outbox status and an allowlisted failure_reason, never the raw failure_code).
--
-- Identity: public.students.id is not public.profiles.id. Operational rows are keyed by
-- students.id. Learning-era rows (assignments/submissions/feedback/questions) are keyed by the
-- login profile and are reached ONLY through students.account_profile_id; when it is NULL those
-- sections report available=false/account_not_linked. Nothing is matched by name or phone.
-- Consultation history is the admissions ledger rows whose converted_student_id is this student.
--
-- Security: SECURITY DEFINER with search_path='' and an explicit auth.uid()+public.is_admin()
-- check; every object fully qualified; EXECUTE for authenticated only; private helpers are not
-- executable by any API role. Free text is never returned: no student/attendance/makeup/plan
-- notes, internal notes, absence reasons, assignment descriptions, submission bodies/file paths,
-- feedback bodies/comments, question/answer bodies, session problem refs / actual progress / next
-- first action / confirmed homework / blocked notes, message bodies, recipient phones (full or
-- last4), raw message failure_code (provider-supplied text; mapped to a fixed allowlist or
-- 'unknown'), follow-up notes, admission note/intake/guardian phone, or audit before/after JSON (only
-- the allowlisted state value is extracted). Reads write no audit rows.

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
-- Each predicate is exactly the one its history branch pages over.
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
    when 'enrollments' then
      return (select count(*) from public.enrollments e where e.student_id = p_student.id);
    when 'admissions' then
      return (select count(*) from public.admission_inquiries i where i.converted_student_id = p_student.id);
    when 'admission_events' then
      return (select count(*) from public.admission_inquiries i
        join public.operations_audit au on au.entity = 'admission_inquiries' and au.entity_id = i.id
        where i.converted_student_id = p_student.id
          and private.student_360_is_admission_state_event(au.action, au.before_data, au.after_data));
    when 'messages' then
      return (select count(*) from public.parent_messages m where m.student_id = p_student.id);
    when 'assignments' then
      if p_student.account_profile_id is null then return null; end if;
      return (select count(*) from public.assignments a where a.student_id = p_student.account_profile_id);
    when 'submissions' then
      if p_student.account_profile_id is null then return null; end if;
      return (select count(*) from public.submissions s
        join public.assignments a on a.id = s.assignment_id and a.student_id = p_student.account_profile_id
        where s.student_id = p_student.account_profile_id);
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

-- One enrollment with its course, class group and the group's full weekly timetable.
create function private.student_360_enrollment(p_enrollment public.enrollments)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_enrollment.id, 'status', p_enrollment.status, 'enrolled_on', p_enrollment.enrolled_on, 'ended_on', p_enrollment.ended_on,
    'created_at', p_enrollment.created_at,
    'course', (select jsonb_build_object('id', c.id, 'name', c.name, 'level', c.level, 'is_active', c.is_active)
      from public.courses c where c.id = p_enrollment.course_id),
    'class_group', (select jsonb_build_object('id', g.id, 'name', g.name, 'is_active', g.is_active)
      from public.class_groups g where g.id = p_enrollment.class_group_id),
    'schedules', coalesce((
      select jsonb_agg(jsonb_build_object(
        'schedule_id', sc.id, 'iso_weekday', sc.iso_weekday, 'local_start_time', left(sc.local_start_time::text, 5),
        'duration_minutes', sc.duration_minutes, 'capacity', sc.capacity,
        'effective_from', sc.effective_from, 'effective_to', sc.effective_to, 'active', sc.active
      ) order by sc.active desc, sc.iso_weekday, sc.local_start_time, sc.effective_from, sc.id)
      from public.class_schedules sc
      where p_enrollment.class_group_id is not null and sc.class_group_id = p_enrollment.class_group_id
    ), '[]'::jsonb)
  )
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

-- Redo-required item count of one submission's review (0 when not reviewed).
create function private.student_360_redo_required(p_submission_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer from public.feedback f
  join public.feedback_items fi on fi.feedback_id = f.id
  where f.submission_id = p_submission_id and fi.redo_required
$$;

-- An admission state read out of an audit JSON value, only if it is a known ledger state.
create function private.student_360_admission_state(p_value text)
returns text
language sql
immutable
security definer
set search_path = ''
as $$
  select case when p_value in ('new', 'contacted', 'consult_scheduled', 'consulted', 'decision_pending', 'enrolled', 'closed') then p_value end
$$;

-- THE admission state-event predicate. The section total, each admission's history_total and the
-- admission_events page all use exactly this, so they always agree:
--   INSERT: the initial state event, only when the inserted state is an allowlisted ledger state;
--   UPDATE: only a real transition — both before and after states allowlisted and different.
-- Every other audit row (choice/consult-time edits that keep the state, unknown or missing state
-- values) is not a state event and is neither counted nor returned.
create function private.student_360_is_admission_state_event(p_action text, p_before jsonb, p_after jsonb)
returns boolean
language sql
immutable
security definer
set search_path = ''
as $$
  select coalesce(case p_action
    when 'INSERT' then private.student_360_admission_state(p_after->>'state') is not null
    when 'UPDATE' then private.student_360_admission_state(p_before->>'state') is not null
      and private.student_360_admission_state(p_after->>'state') is not null
      and p_before->>'state' <> p_after->>'state'
    else false
  end, false)
$$;

-- parent_messages.failure_code is service-role supplied (provider result code, up to 80 chars of
-- free text) and may carry provider text or PII. It is never returned: only this fixed allowlist of
-- outbox-generated codes passes through, anything else is 'unknown'; NULL when there is no code.
create function private.student_360_failure_reason(p_code text)
returns text
language sql
immutable
security definer
set search_path = ''
as $$
  select case
    when p_code is null then null
    when p_code in ('no_primary_guardian_phone', 'provider_failed', 'retry_exhausted') then p_code
    else 'unknown'
  end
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
    'enrollments_total', private.student_360_total(v_student, 'enrollments'),
    'active_enrollments_total', (select count(*) from public.enrollments e where e.student_id = v_student.id and e.status = 'active'),
    'enrollments', coalesce((
      select jsonb_agg(private.student_360_enrollment(x) order by x.enrolled_on desc, x.created_at desc, x.id desc)
      from (
        select e.* from public.enrollments e
        where e.student_id = v_student.id and e.status = 'active'
        order by e.enrolled_on desc, e.created_at desc, e.id desc
        limit 20
      ) x
    ), '[]'::jsonb),
    'counts', jsonb_build_object(
      'attendance', private.student_360_total(v_student, 'attendance'),
      'sessions', private.student_360_total(v_student, 'sessions'),
      'plans', private.student_360_total(v_student, 'plans'),
      'enrollments', private.student_360_total(v_student, 'enrollments'),
      'assignments', private.student_360_total(v_student, 'assignments'),
      'submissions', private.student_360_total(v_student, 'submissions'),
      'questions', private.student_360_total(v_student, 'questions'),
      'admissions', private.student_360_total(v_student, 'admissions'),
      'admission_events', private.student_360_total(v_student, 'admission_events'),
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
  p_before_id text default null,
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
  v_before_uuid uuid;
  v_before_big bigint;
  v_inquiries uuid[];
  v_cursor_at timestamptz;
  v_cursor_id bigint;
  v_limit integer;
  v_total integer;
  v_rows jsonb;
  v_has_more boolean;
  v_last jsonb;
begin
  if p_section is null or p_section not in ('attendance', 'sessions', 'plans', 'enrollments', 'assignments', 'submissions',
      'questions', 'admissions', 'admission_events', 'messages') then
    raise exception 'invalid section' using errcode = '22023';
  end if;
  if (p_before_at is null) <> (p_before_id is null) then
    raise exception 'invalid cursor' using errcode = '22023';
  end if;
  -- Validate the cursor id against the section's id type BEFORE casting it.
  if p_before_id is not null then
    if p_section = 'admission_events' then
      -- Separate IFs: PostgreSQL does not guarantee left-to-right evaluation of OR, so the numeric
      -- cast must not share a condition with the regex check. Shape first, then range, then cast.
      if p_before_id !~ '^[1-9][0-9]{0,18}$' then
        raise exception 'invalid cursor' using errcode = '22023';
      end if;
      if p_before_id::numeric > 9223372036854775807 then
        raise exception 'invalid cursor' using errcode = '22023';
      end if;
      v_before_big := p_before_id::bigint;
    else
      if p_before_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        raise exception 'invalid cursor' using errcode = '22023';
      end if;
      v_before_uuid := p_before_id::uuid;
    end if;
  end if;
  if p_limit is not null and p_limit < 1 then
    raise exception 'invalid limit' using errcode = '22023';
  end if;
  v_limit := least(coalesce(p_limit, 20), 50);

  if p_section in ('assignments', 'submissions', 'questions') and v_profile is null then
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
        and (p_before_at is null or (r.scheduled_at, r.id) < (p_before_at, v_before_uuid))
      order by r.scheduled_at desc, r.id desc
      limit v_limit + 1
    ) x;
  elsif p_section = 'sessions' then
    -- Enumerated states, counts and timestamps only: problem refs, actual progress, next first
    -- action, confirmed homework and blocked notes are free text and never leave the database here.
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select c.submitted_at as k, c.id, jsonb_build_object(
        'id', c.id, 'lesson_date', c.lesson_date, 'submitted_at', c.submitted_at,
        'homework_status', c.homework_status, 'first_focus', c.first_focus, 'caution', c.caution,
        'plan_response', c.plan_response,
        'checkout', (
          select jsonb_build_object('goal_status', o.goal_status, 'redo_result', o.redo_result, 'submitted_at', o.submitted_at)
          from public.session_checkouts o where o.checkin_id = c.id and o.student_id = v_student.id
        ),
        'intervention', (
          select jsonb_build_object('blocked_type', i.blocked_type, 'redo_result', i.redo_result, 'recorded_at', i.recorded_at)
          from public.session_interventions i where i.checkin_id = c.id and i.student_id = v_student.id
          order by i.recorded_at desc, i.id desc limit 1
        ),
        'intervention_count', (
          select count(*) from public.session_interventions i where i.checkin_id = c.id and i.student_id = v_student.id
        )
      ) as item
      from public.session_checkins c
      where c.student_id = v_student.id
        and (p_before_at is null or (c.submitted_at, c.id) < (p_before_at, v_before_uuid))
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
        and (p_before_at is null or (p.created_at, p.id) < (p_before_at, v_before_uuid))
      order by p.created_at desc, p.id desc
      limit v_limit + 1
    ) x;
  elsif p_section = 'enrollments' then
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select e.created_at as k, e.id, private.student_360_enrollment(e) as item
      from public.enrollments e
      where e.student_id = v_student.id
        and (p_before_at is null or (e.created_at, e.id) < (p_before_at, v_before_uuid))
      order by e.created_at desc, e.id desc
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
        'redo_required', case when ls.id is null then 0 else private.student_360_redo_required(ls.id) end
      ) as item
      from public.assignments a
      left join lateral private.student_360_latest_submission(a.id, v_profile) ls on true
      where a.student_id = v_profile
        and (p_before_at is null or (a.created_at, a.id) < (p_before_at, v_before_uuid))
      order by a.created_at desc, a.id desc
      limit v_limit + 1
    ) x;
  elsif p_section = 'submissions' then
    -- Every attempt (not only the latest): review status, timestamps and redo-required count.
    -- Never the submission body, file paths, feedback body or item comments.
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select s.submitted_at as k, s.id, jsonb_build_object(
        'id', s.id, 'assignment_id', a.id, 'assignment_title', a.title, 'attempt_no', s.attempt_no, 'status', s.status,
        'submitted_at', s.submitted_at, 'reviewed_at', s.reviewed_at,
        'has_feedback', exists (select 1 from public.feedback f where f.submission_id = s.id),
        'redo_required', private.student_360_redo_required(s.id)
      ) as item
      from public.submissions s
      join public.assignments a on a.id = s.assignment_id and a.student_id = v_profile
      where s.student_id = v_profile
        and (p_before_at is null or (s.submitted_at, s.id) < (p_before_at, v_before_uuid))
      order by s.submitted_at desc, s.id desc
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
        and (p_before_at is null or (q.created_at, q.id) < (p_before_at, v_before_uuid))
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
        'history_total', (select count(*) from public.operations_audit au where au.entity = 'admission_inquiries' and au.entity_id = i.id
          and private.student_360_is_admission_state_event(au.action, au.before_data, au.after_data))
      ) as item
      from public.admission_inquiries i
      where i.converted_student_id = v_student.id
        and (p_before_at is null or (i.created_at, i.id) < (p_before_at, v_before_uuid))
      order by i.created_at desc, i.id desc
      limit v_limit + 1
    ) x;
  elsif p_section = 'admission_events' then
    -- State events (private.student_360_is_admission_state_event) of inquiries converted to this
    -- student. Only allowlisted fields: never the raw before/after JSON, actor id or device id. The
    -- bigint id is returned as text.
    -- Plan: the student's inquiry ids are resolved first (converted_student partial index), then ONE
    -- ordered scan of operations_audit_admission_events_idx (occurred_at desc, id desc, entity_id)
    -- WHERE entity = 'admission_inquiries': the keyset bound is an index condition (no OR, the
    -- first page uses an 'infinity' sentinel), entity_id is checked from the index tuple, and the
    -- scan stops after v_limit + 1 matches, so no Sort. Tradeoff: entries of OTHER students'
    -- inquiries between the cursor and the page end are still walked (index-only checks, no heap
    -- visit), and this student's non-state audit rows cost a heap visit for the state predicate.
    -- The planner may still prefer operations_audit_entity_idx + Sort when it estimates few rows;
    -- that Sort is bounded by this student's own inquiries' audit rows, never the global table.
    v_inquiries := array(select i.id from public.admission_inquiries i where i.converted_student_id = v_student.id);
    v_cursor_at := coalesce(p_before_at, 'infinity'::timestamptz);
    v_cursor_id := coalesce(v_before_big, 9223372036854775807);
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select au.occurred_at as k, au.id, jsonb_build_object(
        'id', au.id::text, 'inquiry_id', au.entity_id,
        'inquiry_source', (select i.source from public.admission_inquiries i where i.id = au.entity_id and i.converted_student_id = v_student.id),
        'action', au.action,
        'from_state', private.student_360_admission_state(au.before_data->>'state'),
        'to_state', private.student_360_admission_state(au.after_data->>'state'),
        'actor_kind', au.actor_kind, 'occurred_at', au.occurred_at
      ) as item
      from public.operations_audit au
      where au.entity = 'admission_inquiries' and au.entity_id = any(v_inquiries)
        and private.student_360_is_admission_state_event(au.action, au.before_data, au.after_data)
        and (au.occurred_at, au.id) < (v_cursor_at, v_cursor_id)
      order by au.occurred_at desc, au.id desc
      limit v_limit + 1
    ) x;
  else -- messages
    select coalesce(jsonb_agg(jsonb_build_object('k', x.k, 'id', x.id, 'item', x.item) order by x.k desc, x.id desc), '[]'::jsonb) into v_rows
    from (
      select m.created_at as k, m.id, jsonb_build_object(
        'id', m.id, 'message_type', m.message_type, 'status', m.status, 'dry_run', m.dry_run,
        'created_at', m.created_at, 'approved_at', m.approved_at, 'queued_at', m.queued_at, 'sent_at', m.sent_at,
        'delivered_at', m.delivered_at, 'failed_at', m.failed_at, 'failure_reason', private.student_360_failure_reason(m.failure_code),
        'cancelled_at', m.cancelled_at, 'manual_followup_at', m.manual_followup_at,
        'attempts', (select count(*) from public.message_delivery_attempts da where da.message_id = m.id),
        'provider', (select da.provider from public.message_delivery_attempts da where da.message_id = m.id order by da.attempt_no desc limit 1)
      ) as item
      from public.parent_messages m
      where m.student_id = v_student.id
        and (p_before_at is null or (m.created_at, m.id) < (p_before_at, v_before_uuid))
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
    'next_cursor', case when v_has_more then jsonb_build_object('before_at', v_last->'k', 'before_id', v_last->>'id') else null end
  );
end;
$$;

-- Supporting indexes: per-student filter + (sort timestamp desc, id desc) so each count is an index
-- range and each keyset page is an ordered index scan without a sort. Identifier/timestamp columns
-- only (no PII). Already covered by existing indexes, so not duplicated here:
--   attendance_records (student_id, scheduled_at desc) — unique per (student_id, scheduled_at), no tie;
--   questions (student_id, created_at desc); operations_audit (entity, entity_id, occurred_at desc)
--   for the per-inquiry state-event counts (total / history_total); session_checkouts.checkin_id (unique); session_interventions
--   (checkin_id, recorded_at desc); makeup_plans.attendance_id (unique); feedback.submission_id
--   (unique); feedback_items (feedback_id); daily_learning_plan_items (plan_id, sort_order) unique;
--   message_delivery_attempts (message_id, attempt_no) unique; enrollments (student_id, status).
create index session_checkins_student_submitted_idx on public.session_checkins (student_id, submitted_at desc, id desc);
create index daily_learning_plans_student_created_idx on public.daily_learning_plans (student_id, created_at desc, id desc);
create index assignments_student_created_idx on public.assignments (student_id, created_at desc, id desc);
create index admission_inquiries_converted_student_idx on public.admission_inquiries (converted_student_id, created_at desc, id desc)
  where converted_student_id is not null;
create index parent_messages_student_created_idx on public.parent_messages (student_id, created_at desc, id desc);
create index enrollments_student_created_idx on public.enrollments (student_id, created_at desc, id desc);
create index submissions_student_submitted_idx on public.submissions (student_id, submitted_at desc, id desc);
-- admission_events page: global (occurred_at, id) order restricted to admission audit rows, with
-- entity_id carried in the index so other students' rows are rejected without a heap visit. The
-- existing (entity, entity_id, occurred_at) index cannot return one ordered stream across several
-- inquiry ids, so it would need a Sort of every candidate. Identifier/timestamp columns only.
create index operations_audit_admission_events_idx on public.operations_audit (occurred_at desc, id desc, entity_id)
  where entity = 'admission_inquiries';
-- Timetable join per enrollment: the existing class_schedules indexes are partial (active only).
create index class_schedules_class_group_idx on public.class_schedules (class_group_id);

revoke all on function private.student_360_student(uuid) from public, anon, authenticated, service_role;
revoke all on function private.student_360_total(public.students, text) from public, anon, authenticated, service_role;
revoke all on function private.student_360_schedule_label(uuid) from public, anon, authenticated, service_role;
revoke all on function private.student_360_enrollment(public.enrollments) from public, anon, authenticated, service_role;
revoke all on function private.student_360_latest_submission(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function private.student_360_redo_required(uuid) from public, anon, authenticated, service_role;
revoke all on function private.student_360_admission_state(text) from public, anon, authenticated, service_role;
revoke all on function private.student_360_is_admission_state_event(text, jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function private.student_360_failure_reason(text) from public, anon, authenticated, service_role;
revoke all on function public.admin_student_360(uuid) from public, anon, authenticated, service_role;
revoke all on function public.admin_student_360_history(uuid, text, timestamptz, text, integer) from public, anon, authenticated, service_role;
grant execute on function public.admin_student_360(uuid) to authenticated;
grant execute on function public.admin_student_360_history(uuid, text, timestamptz, text, integer) to authenticated;
