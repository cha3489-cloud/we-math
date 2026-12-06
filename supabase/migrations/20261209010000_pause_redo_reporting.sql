-- Temporarily remove unverified session-pilot redo results from operator evidence and newly
-- composed parent reports. Underlying source columns remain intact for a later verified redesign.
create or replace function private.daily_report_source(p_checkin_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'homework_status', c.homework_status,
    'first_focus', c.first_focus,
    'caution', c.caution,
    'plan_response', case when c.plan_id is null then null else c.plan_response end,
    'problem_refs', c.problem_refs,
    'attendance_status', (select r.status from public.attendance_records r where r.id = c.attendance_id and r.status in ('present', 'late')),
    'intervention', (
      select jsonb_build_object('actual_progress', private.daily_report_line_text(iv.actual_progress),
        'next_first_action', private.daily_report_line_text(iv.next_first_action),
        'confirmed_homework', private.daily_report_line_text(iv.confirmed_homework), 'recorded_at', iv.recorded_at)
      from public.session_interventions iv where iv.checkin_id = c.id
      order by iv.recorded_at desc, iv.id desc limit 1
    ),
    'checkout', (
      select jsonb_build_object('goal_status', co.goal_status, 'next_problem_refs', co.next_problem_refs)
      from public.session_checkouts co where co.checkin_id = c.id
    )
  )
  from public.session_checkins c where c.id = p_checkin_id
$$;

create or replace function private.daily_report_compose(p_checkin_id uuid)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_checkin public.session_checkins%rowtype;
  v_source jsonb := private.daily_report_source(p_checkin_id);
  v_template public.message_templates%rowtype;
  v_name text;
  v_lines text[] := array[]::text[];
  v_iv jsonb := v_source -> 'intervention';
  v_co jsonb := v_source -> 'checkout';
  v_value text;
begin
  select * into v_checkin from public.session_checkins where id = p_checkin_id;
  select name into v_name from public.students where id = v_checkin.student_id;
  select * into v_template from public.message_templates where message_type = 'daily_report';

  v_lines := v_lines || ('- 숙제(학생 체크): ' || case v_checkin.homework_status
    when 'complete' then '완료' when 'partial' then '일부 완료' else '미완료' end);
  v_lines := v_lines || ('- 오늘 먼저 할 것(학생 선택): ' || case v_checkin.first_focus
    when 'previous_errors' then '지난 오답' when 'stuck_problem' then '막힌 문제' when 'concept' then '개념 질문' else '새 진도' end);
  if v_source ->> 'plan_response' is not null then
    v_lines := v_lines || ('- 학습 계획: ' || case v_source ->> 'plan_response' when 'confirm' then '확인 후 진행' else '변경 요청' end);
  end if;
  if v_checkin.problem_refs is not null then
    v_lines := v_lines || ('- 확인할 문제(학생 입력): ' || private.daily_report_line_text(v_checkin.problem_refs));
  end if;
  v_value := v_iv ->> 'actual_progress';
  if v_value is not null then v_lines := v_lines || ('- 오늘 진행: ' || v_value); end if;
  if v_co ->> 'goal_status' is not null then
    v_lines := v_lines || ('- 마무리 목표(학생 체크): ' || case v_co ->> 'goal_status'
      when 'complete' then '완료' when 'partial' then '일부 완료' else '다음 시간에 이어서' end);
  end if;
  v_value := v_iv ->> 'next_first_action';
  if v_value is not null then v_lines := v_lines || ('- 다음 시간 첫 할 일: ' || v_value); end if;
  v_value := private.daily_report_line_text(v_co ->> 'next_problem_refs');
  if v_value is not null then v_lines := v_lines || ('- 다음 문제(학생 입력): ' || v_value); end if;
  v_value := v_iv ->> 'confirmed_homework';
  if v_value is not null then v_lines := v_lines || ('- 숙제: ' || v_value); end if;

  return left(replace(replace(replace(v_template.body,
    '#{학생명}', coalesce(v_name, '')),
    '#{수업일}', to_char(v_checkin.lesson_date, 'FMMM"월" FMDD"일"')),
    '#{리포트}', array_to_string(v_lines, E'\n')), 1000);
end;
$$;

-- The pre-existing Student 360 history function is retained privately as the data loader. The
-- public wrapper strips only session-pilot redo_result keys; assignment/submission redo remains.
alter function public.admin_student_360_history(uuid, text, timestamptz, text, integer) set schema private;
alter function private.admin_student_360_history(uuid, text, timestamptz, text, integer) rename to student_360_history_raw;

create function private.student_360_strip_session_redo(p_item jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  with checkout_stripped as (
    select case
      when jsonb_typeof(p_item -> 'checkout') = 'object'
        then jsonb_set(p_item, '{checkout}', (p_item -> 'checkout') - 'redo_result', false)
      else p_item
    end as item
  )
  select case
    when jsonb_typeof(item -> 'intervention') = 'object'
      then jsonb_set(item, '{intervention}', (item -> 'intervention') - 'redo_result', false)
    else item
  end
  from checkout_stripped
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
  v_result jsonb;
  v_items jsonb;
begin
  v_result := private.student_360_history_raw(p_student_id, p_section, p_before_at, p_before_id, p_limit);
  if p_section = 'sessions' and jsonb_typeof(v_result -> 'items') = 'array' then
    select coalesce(jsonb_agg(private.student_360_strip_session_redo(e.value) order by e.ordinality), '[]'::jsonb)
      into v_items
      from jsonb_array_elements(v_result -> 'items') with ordinality e;
    v_result := jsonb_set(v_result, '{items}', v_items, false);
  end if;
  return v_result;
end;
$$;

revoke all on function private.student_360_history_raw(uuid, text, timestamptz, text, integer) from public, anon, authenticated, service_role;
revoke all on function private.student_360_strip_session_redo(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.admin_student_360_history(uuid, text, timestamptz, text, integer) from public, anon, authenticated, service_role;
grant execute on function public.admin_student_360_history(uuid, text, timestamptz, text, integer) to authenticated;
