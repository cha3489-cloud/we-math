-- Admin Home canonical snapshot (contract admin_home_snapshot.v1).
-- Additive: one private implementation and one admin-only public RPC, plus two additive
-- redefinitions of existing private helpers behind the admin-only today-operations reads
-- (operations_session_json, operations_queue_counts; see the end of this file) so the Home
-- 출석 미확인 / 하원 확인 필요 destination can show the same population as the Home counts. No table,
-- index, grant widening or data change; no existing key changes meaning. Every count is derived
-- server-side from canonical tables joined by declared keys; is_test_data students (and accounts
-- linked to them) are excluded and reported as excluded_test. The payload carries no names,
-- phones, notes, bodies, titles or provider text — only versioned counts and opaque UUIDs.
--
--   { version: 'admin_home_snapshot.v1',
--     generated_at: 'YYYY-MM-DDTHH:MI:SS.US' || 'Z' (UTC),  as_of_day: 'YYYY-MM-DD' (Asia/Seoul),
--     metrics: [ { key, count, excluded_test, unlinked } × 17, fixed order ],
--     needs_action_students: [ { profile_id, student_id | null } ] ordered by profile_id }
--
-- `unlinked` is an integer only for account-linked domains (assignments, questions, students
-- needing action), which reach the registry solely through students.account_profile_id; it is
-- null for registry-keyed metrics. The private function takes the instant explicitly so tests can
-- pin semantics; the public RPC always passes now().

create function private.admin_home_snapshot_for(p_now timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  -- [day_start, day_end) is the KST calendar day as an instant range, so today's sessions are found
  -- through the existing class_sessions_starts_idx (starts_at, status) without a new index.
  with day as (
    select k.d, (k.d::timestamp at time zone 'Asia/Seoul') as day_start, ((k.d + 1)::timestamp at time zone 'Asia/Seoul') as day_end
    from (select (p_now at time zone 'Asia/Seoul')::date as d) k
  ),
  -- Today (KST) attendance. Mirrors classifySessions() in src/portal/operations-dashboard.js:
  -- a scheduled row with an active exception is a planned exception, not missing; otherwise it is
  -- missing on an open 'missing' follow-up or once the scheduled session passed
  -- starts_at + missing_after_minutes. A present/late row needs checkout on an open
  -- 'checkout_needed' follow-up or 30 minutes after ends_at without a checkout.
  -- "Has an active exception" is the canonical unique-active predicate
  -- (attendance_exceptions_one_active_idx, also used by operations_queue_counts and the older
  -- bucket below). It is the same rule as the row JSON's "latest non-cancelled exception is
  -- active": exceptions are always inserted active with created_at := now() (immutable), at most
  -- one is active, and a final status never changes back, so an active exception is never older
  -- than another non-cancelled one. Only an exact created_at tie could make "latest" ambiguous;
  -- this predicate does not depend on order at all, and operations_session_json below breaks the
  -- tie the same way (active first).
  today_rows as (
    select st.is_test_data as test,
      (r.status = 'scheduled'
        and not x.active_exception
        and (x.missing_open or (s.status = 'scheduled' and p_now > s.starts_at + make_interval(mins => s.missing_after_minutes)))) as missing,
      (r.status in ('present', 'late')
        and (x.checkout_open or (r.checked_in_at is not null and r.checked_out_at is null and p_now > s.ends_at + interval '30 minutes'))) as checkout
    from day
    join public.class_sessions s on s.starts_at >= day.day_start and s.starts_at < day.day_end and s.status <> 'cancelled'
    join public.attendance_records r on r.class_session_id = s.id
    join public.students st on st.id = r.student_id
    cross join lateral (
      select
        exists (select 1 from public.attendance_exceptions e where e.student_id = r.student_id and e.class_session_id = r.class_session_id and e.status = 'active') as active_exception,
        exists (select 1 from public.attendance_followups f where f.attendance_id = r.id and f.kind = 'missing' and f.status = 'open') as missing_open,
        exists (select 1 from public.attendance_followups f where f.attendance_id = r.id and f.kind = 'checkout_needed' and f.status = 'open') as checkout_open
    ) x
  ),
  -- Older unresolved attendance: exactly private.is_older_unresolved() (no rolling cutoff) with the
  -- bucket rules of private.operations_queue_counts().
  older_rows as (
    select st.is_test_data as test,
      (r.status = 'scheduled' and not x.active_exception) as missing,
      (r.status in ('present', 'late') and (x.checkout_open or (r.checked_out_at is null and p_now > s.ends_at + interval '30 minutes'))) as checkout
    from day
    cross join public.attendance_records r
    join public.class_sessions s on s.id = r.class_session_id
    join public.students st on st.id = r.student_id
    cross join lateral (
      select
        exists (select 1 from public.attendance_exceptions e where e.student_id = r.student_id and e.class_session_id = r.class_session_id and e.status = 'active') as active_exception,
        exists (select 1 from public.attendance_followups f where f.attendance_id = r.id and f.kind = 'checkout_needed' and f.status = 'open') as checkout_open
    ) x
    where private.is_older_unresolved(r, s, day.d)
  ),
  attendance as (
    select
      (select count(*) filter (where not t.test) from today_rows t)::integer as sessions_today,
      (select count(*) filter (where t.test) from today_rows t)::integer as sessions_today_test,
      (select count(*) filter (where t.missing and not t.test) from today_rows t)::integer as missing_today,
      (select count(*) filter (where t.missing and t.test) from today_rows t)::integer as missing_today_test,
      (select count(*) filter (where t.checkout and not t.test) from today_rows t)::integer as checkout_today,
      (select count(*) filter (where t.checkout and t.test) from today_rows t)::integer as checkout_today_test,
      (select count(*) filter (where o.missing and not o.test) from older_rows o)::integer as missing_older,
      (select count(*) filter (where o.missing and o.test) from older_rows o)::integer as missing_older_test,
      (select count(*) filter (where o.checkout and not o.test) from older_rows o)::integer as checkout_older,
      (select count(*) filter (where o.checkout and o.test) from older_rows o)::integer as checkout_older_test
  ),
  -- Learning work lives on login accounts (public.profiles). The only declared bridge to the
  -- registry is students.account_profile_id (unique, so one profile never maps to two students):
  -- linked to a test student → excluded; no registry row → counted and reported as unlinked.
  -- Assignment state mirrors adminWorkflowMeta() in src/portal/domain.js over active (not
  -- suspended) accounts: principal_check when the latest attempt is a 2nd+ needs_revision or a
  -- never-submitted assignment is at least 48 hours past due; else the latest attempt status;
  -- else overdue once past due; else open.
  assignment_rows as (
    select a.student_id as profile_id, link.id as student_id, coalesce(link.is_test_data, false) as test,
      case
        when (l.status = 'needs_revision' and l.attempt_no >= 2)
          or (l.attempt_no is null and a.due_at is not null and a.due_at <= p_now - interval '48 hours') then 'principal_check'
        when l.attempt_no is not null then l.status::text
        when a.due_at is not null and a.due_at < p_now then 'overdue'
        else 'open'
      end as state
    from public.assignments a
    join public.profiles p on p.id = a.student_id and p.suspended_at is null
    left join public.students link on link.account_profile_id = a.student_id
    left join lateral (
      select s.status, s.attempt_no from public.submissions s
      where s.assignment_id = a.id order by s.attempt_no desc limit 1
    ) l on true
  ),
  -- Open questions keep the existing inbox/count population (every account, suspended included);
  -- only active accounts make a student "need action", exactly like summarizeStudentOperations().
  question_rows as (
    select q.student_id as profile_id, link.id as student_id, coalesce(link.is_test_data, false) as test,
      p.suspended_at is null as active
    from public.questions q
    join public.profiles p on p.id = q.student_id
    left join public.students link on link.account_profile_id = q.student_id
    where q.status = 'open'
  ),
  action_students as (
    select distinct r.profile_id, r.student_id, r.test
    from (
      select a.profile_id, a.student_id, a.test from assignment_rows a where a.state in ('principal_check', 'overdue', 'needs_revision', 'submitted')
      union all
      select q.profile_id, q.student_id, q.test from question_rows q where q.active
    ) r
  ),
  learning as (
    select
      (select count(*) filter (where a.state = 'principal_check' and not a.test) from assignment_rows a)::integer as principal_check,
      (select count(*) filter (where a.state = 'principal_check' and a.test) from assignment_rows a)::integer as principal_check_test,
      (select count(*) filter (where a.state = 'principal_check' and not a.test and a.student_id is null) from assignment_rows a)::integer as principal_check_unlinked,
      (select count(*) filter (where a.state = 'submitted' and not a.test) from assignment_rows a)::integer as submitted,
      (select count(*) filter (where a.state = 'submitted' and a.test) from assignment_rows a)::integer as submitted_test,
      (select count(*) filter (where a.state = 'submitted' and not a.test and a.student_id is null) from assignment_rows a)::integer as submitted_unlinked,
      (select count(*) filter (where a.state = 'needs_revision' and not a.test) from assignment_rows a)::integer as needs_revision,
      (select count(*) filter (where a.state = 'needs_revision' and a.test) from assignment_rows a)::integer as needs_revision_test,
      (select count(*) filter (where a.state = 'needs_revision' and not a.test and a.student_id is null) from assignment_rows a)::integer as needs_revision_unlinked,
      (select count(*) filter (where a.state = 'overdue' and not a.test) from assignment_rows a)::integer as overdue,
      (select count(*) filter (where a.state = 'overdue' and a.test) from assignment_rows a)::integer as overdue_test,
      (select count(*) filter (where a.state = 'overdue' and not a.test and a.student_id is null) from assignment_rows a)::integer as overdue_unlinked,
      (select count(*) filter (where not q.test) from question_rows q)::integer as questions,
      (select count(*) filter (where q.test) from question_rows q)::integer as questions_test,
      (select count(*) filter (where not q.test and q.student_id is null) from question_rows q)::integer as questions_unlinked,
      (select count(*) filter (where not s.test) from action_students s)::integer as needing_action,
      (select count(*) filter (where s.test) from action_students s)::integer as needing_action_test,
      (select count(*) filter (where not s.test and s.student_id is null) from action_students s)::integer as needing_action_unlinked
  ),
  registry as (
    select
      count(*) filter (where s.status = 'active' and not s.is_test_data)::integer as active,
      count(*) filter (where s.status = 'active' and s.is_test_data)::integer as active_test,
      count(*) filter (where s.status = 'paused' and not s.is_test_data)::integer as paused,
      count(*) filter (where s.status = 'paused' and s.is_test_data)::integer as paused_test,
      count(*) filter (where s.status = 'returning' and not s.is_test_data)::integer as returning,
      count(*) filter (where s.status = 'returning' and s.is_test_data)::integer as returning_test,
      count(*) filter (where s.status = 'withdrawn' and not s.is_test_data)::integer as withdrawn,
      count(*) filter (where s.status = 'withdrawn' and s.is_test_data)::integer as withdrawn_test
    from public.students s
  ),
  metric(ord, key, count, excluded_test, unlinked) as (
    select v.* from registry r cross join attendance a cross join learning l cross join lateral (values
      (1, 'students_active', r.active, r.active_test, null::integer),
      (2, 'students_paused', r.paused, r.paused_test, null),
      (3, 'students_returning', r.returning, r.returning_test, null),
      (4, 'students_withdrawn', r.withdrawn, r.withdrawn_test, null),
      (5, 'sessions_today', a.sessions_today, a.sessions_today_test, null),
      (6, 'attendance_missing_today', a.missing_today, a.missing_today_test, null),
      (7, 'attendance_missing_older', a.missing_older, a.missing_older_test, null),
      (8, 'attendance_missing', a.missing_today + a.missing_older, a.missing_today_test + a.missing_older_test, null),
      (9, 'checkout_needed_today', a.checkout_today, a.checkout_today_test, null),
      (10, 'checkout_needed_older', a.checkout_older, a.checkout_older_test, null),
      (11, 'checkout_needed', a.checkout_today + a.checkout_older, a.checkout_today_test + a.checkout_older_test, null),
      (12, 'assignments_principal_check', l.principal_check, l.principal_check_test, l.principal_check_unlinked),
      (13, 'assignments_submitted', l.submitted, l.submitted_test, l.submitted_unlinked),
      (14, 'assignments_needs_revision', l.needs_revision, l.needs_revision_test, l.needs_revision_unlinked),
      (15, 'assignments_overdue', l.overdue, l.overdue_test, l.overdue_unlinked),
      (16, 'questions_open', l.questions, l.questions_test, l.questions_unlinked),
      (17, 'students_needing_action', l.needing_action, l.needing_action_test, l.needing_action_unlinked)
    ) v
  )
  select jsonb_build_object(
    'version', 'admin_home_snapshot.v1',
    'generated_at', to_char(p_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'as_of_day', to_char((p_now at time zone 'Asia/Seoul')::date, 'YYYY-MM-DD'),
    'metrics', (select jsonb_agg(jsonb_build_object('key', m.key, 'count', m.count, 'excluded_test', m.excluded_test, 'unlinked', m.unlinked) order by m.ord) from metric m),
    'needs_action_students', coalesce((
      select jsonb_agg(jsonb_build_object('profile_id', s.profile_id, 'student_id', s.student_id) order by s.profile_id)
      from action_students s where not s.test
    ), '[]'::jsonb)
  )
$$;

-- ── today-attendance destination: same population as the Home counts ─────────────────────────
-- The Home action 출석 미확인 / 하원 확인 필요 opens today's operations (admin_today_operations and
-- admin_operations_queue_page). Those admin-only reads keep every row, and now say which rows
-- belong to is_test_data students so the destination can show exactly the population Home
-- counts, with test rows in their own bucket. Two existing private functions are redefined here,
-- additively; no key changes meaning.
--
-- operations_session_json, redefined from 20261210000000_individual_attendance_sessions.sql:
--   1. adds 'is_test_data' (the registry flag of the row's student; a boolean, no PII);
--   2. orders the displayed exception deterministically on an exact created_at tie (active
--      first, then id), so the destination classifies a row exactly like the Home count above.
--      Outside a tie the selected exception is unchanged.
create or replace function private.is_older_unresolved(p_record public.attendance_records, p_session public.class_sessions, p_day date)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with ref as (
    select coalesce(nullif(current_setting('sequence.operations_as_of', true), '')::timestamptz, now()) as at
  )
  select (p_session.starts_at at time zone 'Asia/Seoul')::date < p_day
     and p_session.status <> 'cancelled'
     and (
       exists (
         select 1 from public.attendance_followups f, ref
         where f.attendance_id = p_record.id and f.opened_at <= ref.at
           and (f.resolved_at is null or f.resolved_at > ref.at)
       )
       or (p_record.status = 'scheduled' and p_session.status = 'scheduled')
       or (
         p_record.status in ('present', 'late')
         and exists (
           select 1 from public.daily_learning_plans p
           where p.student_id = p_record.student_id and p.plan_date = (p_session.starts_at at time zone 'Asia/Seoul')::date and p.status = 'draft'
         )
         and not exists (
           select 1 from public.daily_learning_plans p
           where p.student_id = p_record.student_id and p.plan_date = (p_session.starts_at at time zone 'Asia/Seoul')::date and p.status = 'published'
         )
       )
       or exists (select 1 from public.parent_messages m where m.attendance_id = p_record.id and private.is_draft_parent_message(m))
     )
$$;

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
      select jsonb_build_object('id', e.id, 'type', e.exception_type,
                                'status', case when e.status = 'active' or e.updated_at > ref.at then 'active' else e.status end,
                                'expected_arrival_at', e.expected_arrival_at, 'reason_category', e.reason_category)
      from public.attendance_exceptions e
      where e.student_id = r.student_id and e.class_session_id = r.class_session_id
        and e.created_at <= ref.at and (e.status <> 'cancelled' or e.updated_at > ref.at)
      order by e.created_at desc, (e.status = 'active' or e.updated_at > ref.at) desc, e.id desc limit 1
    ),
    'open_followups', coalesce((
      select jsonb_agg(f.kind order by f.kind) from public.attendance_followups f
      where f.attendance_id = r.id and f.opened_at <= ref.at and (f.resolved_at is null or f.resolved_at > ref.at)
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
      where ls.attendance_id = r.id and ls.status = 'active' and ls.expires_at > ref.at
    ),
    'is_test_data', st.is_test_data
  )
  from public.attendance_records r
  join public.class_sessions s on s.id = r.class_session_id
  left join public.class_groups g on g.id = s.class_group_id
  join public.students st on st.id = r.student_id
  cross join lateral (
    select coalesce(nullif(current_setting('sequence.operations_as_of', true), '')::timestamptz, now()) as at
  ) ref
  where r.id = p_attendance_id
$$;

-- operations_queue_counts, redefined from 20261115050000_recurring_schedules_operations_tick.sql.
-- Every existing key keeps counting all rows. unresolved_sessions.excluded_test carries the same
-- bucket counts for is_test_data students only, so the destination can show the real population
-- (key − excluded_test.key) without loading every page.
create or replace function private.operations_queue_counts(p_day date)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'unresolved_sessions', (
      select b.all_rows || jsonb_build_object('excluded_test', b.test_rows)
      from (
        select
          jsonb_build_object(
            'total', count(*),
            'missing', count(*) filter (where x.missing),
            'planned_exceptions', count(*) filter (where x.planned),
            'present', count(*) filter (where r.status = 'present'),
            'late', count(*) filter (where r.status = 'late'),
            'absent', count(*) filter (where r.status in ('absent', 'excused')),
            'checkout_needed', count(*) filter (where x.checkout),
            'plan_missing', count(*) filter (where x.plan_missing)
          ) as all_rows,
          jsonb_build_object(
            'total', count(*) filter (where st.is_test_data),
            'missing', count(*) filter (where st.is_test_data and x.missing),
            'planned_exceptions', count(*) filter (where st.is_test_data and x.planned),
            'present', count(*) filter (where st.is_test_data and r.status = 'present'),
            'late', count(*) filter (where st.is_test_data and r.status = 'late'),
            'absent', count(*) filter (where st.is_test_data and r.status in ('absent', 'excused')),
            'checkout_needed', count(*) filter (where st.is_test_data and x.checkout),
            'plan_missing', count(*) filter (where st.is_test_data and x.plan_missing)
          ) as test_rows
        from public.attendance_records r
        join public.class_sessions s on s.id = r.class_session_id
        join public.students st on st.id = r.student_id
        cross join lateral (
          select coalesce(nullif(current_setting('sequence.operations_as_of', true), '')::timestamptz, now()) as at
        ) ref
        cross join lateral (
          select
            exists (
              select 1 from public.attendance_exceptions e
              where e.student_id = r.student_id and e.class_session_id = r.class_session_id
                and e.created_at <= ref.at and (e.status = 'active' or e.updated_at > ref.at)
            ) as active_exception,
            exists (
              select 1 from public.attendance_followups f
              where f.attendance_id = r.id and f.kind = 'checkout_needed'
                and f.opened_at <= ref.at and (f.resolved_at is null or f.resolved_at > ref.at)
            ) as checkout_open,
            exists (select 1 from public.daily_learning_plans p where p.student_id = r.student_id and p.plan_date = (s.starts_at at time zone 'Asia/Seoul')::date and p.status = 'published') as plan_published
        ) y
        cross join lateral (
          select
            (r.status = 'scheduled' and not y.active_exception) as missing,
            (r.status = 'scheduled' and y.active_exception) as planned,
            (r.status in ('present', 'late') and (y.checkout_open or (r.checked_out_at is null and ref.at > s.ends_at + interval '30 minutes'))) as checkout,
            (r.status in ('present', 'late') and not y.plan_published) as plan_missing
        ) x
        where private.is_older_unresolved(r, s, p_day)
      ) b
    ),
    'failed_messages', (
      select jsonb_build_object('total', count(*))
      from public.parent_messages m where m.status = 'failed' and m.manual_followup_at is null
    ),
    'draft_messages', (
      select jsonb_build_object('total', count(*))
      from public.parent_messages m where private.is_draft_parent_message(m)
    ),
    'makeup_drafts', (
      select jsonb_build_object(
        'total', count(*),
        'planned_absence_drafts', count(*) filter (where b.origin = 'planned_absence' and b.status = 'draft'),
        'makeup_followup', count(*) filter (where b.status = 'manual_followup')
      )
      from public.makeup_offer_batches b where b.status in ('draft', 'manual_followup')
    )
  )
$$;

create function public.admin_today_operations_v1(p_as_of timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'admin required' using errcode = '42501';
  end if;
  if p_as_of is null then
    raise exception 'as-of instant required' using errcode = '22023';
  end if;
  perform set_config('sequence.operations_as_of', p_as_of::text, true);
  return private.admin_operations_snapshot_for((p_as_of at time zone 'Asia/Seoul')::date);
end;
$$;

create function public.admin_operations_queue_page_v1(p_queue text, p_cursor text, p_as_of timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'admin required' using errcode = '42501';
  end if;
  if p_as_of is null then
    raise exception 'as-of instant required' using errcode = '22023';
  end if;
  perform set_config('sequence.operations_as_of', p_as_of::text, true);
  return private.operations_queue_page(p_queue, (p_as_of at time zone 'Asia/Seoul')::date, p_cursor, 50);
end;
$$;

create function public.admin_home_snapshot_v1()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'admin required' using errcode = '42501';
  end if;
  return private.admin_home_snapshot_for(now());
end;
$$;

revoke all on function private.admin_home_snapshot_for(timestamptz) from public, anon, authenticated, service_role;
revoke all on function private.operations_session_json(uuid) from public, anon, authenticated, service_role;
revoke all on function private.operations_queue_counts(date) from public, anon, authenticated, service_role;
revoke all on function public.admin_operations_queue_page_v1(text, text, timestamptz) from public, anon, service_role;
revoke all on function public.admin_today_operations_v1(timestamptz) from public, anon, service_role;
revoke all on function public.admin_home_snapshot_v1() from public, anon, service_role;
grant execute on function public.admin_operations_queue_page_v1(text, text, timestamptz) to authenticated;
grant execute on function public.admin_today_operations_v1(timestamptz) to authenticated;
grant execute on function public.admin_home_snapshot_v1() to authenticated;
