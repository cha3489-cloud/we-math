-- Phase 3 "수업기록 → 데일리 리포트": a parent-facing daily report draft assembled from the existing
-- session pilot records (check-in, latest intervention, checkout), edited and approved by an admin,
-- then explicitly published into the existing parent_messages outbox. Additive and admin-only.
--
-- Boundary:
--   * Canonical source: public.session_checkins.id. Operational identity: students.id. Nothing is ever
--     matched by name or phone. One daily_report message per check-in (partial unique index) with the
--     stable idempotency key 'daily_report:<checkin_id>'.
--   * Reuses parent_messages + private.parent_message_recipients + the existing dispatcher, lease and
--     idempotency state machine. No new sender/outbox, no provider call here, dry-run stays the default.
--   * Only public candidate text (problem_refs, next_problem_refs, actual_progress, next_first_action,
--     confirmed_homework) and constrained enums/dates enter the draft. blocked_note, attendance notes,
--     student/guardian notes, plan owner/internal notes, audit JSON, failure codes, question/submission/
--     admission text and full phone numbers never do.
--   * State flow draft → approved → queued, each step an exact (revision, body hash) compare-and-set.
--     The template stays unapproved until an admin explicitly approves it.

-- ── message type ────────────────────────────────────────────────────────────
alter table public.message_templates drop constraint message_templates_message_type_check;
alter table public.message_templates add constraint message_templates_message_type_check
  check (message_type in ('present', 'late', 'missing', 'absent', 'checkout', 'makeup_offer', 'daily_report'));
alter table public.parent_messages drop constraint parent_messages_message_type_check;
alter table public.parent_messages add constraint parent_messages_message_type_check
  check (message_type in ('present', 'late', 'missing', 'absent', 'checkout', 'makeup_offer', 'daily_report'));

-- Unapproved on purpose: approval stays an explicit admin_approve_message_template('daily_report') call.
insert into public.message_templates (template_code, message_type, body)
values ('daily_report', 'daily_report', E'[시퀀스 수학] #{학생명} 학생 #{수업일} 수업 리포트\n#{리포트}');

-- ── report identity and revision ────────────────────────────────────────────
alter table public.parent_messages
  add column session_checkin_id uuid references public.session_checkins(id) on delete restrict,
  add column daily_report_revision integer check (daily_report_revision is null or daily_report_revision > 0),
  add column daily_report_body_hash text check (daily_report_body_hash is null or daily_report_body_hash ~ '^[0-9a-f]{64}$'),
  add column daily_report_source_hash text check (daily_report_source_hash is null or daily_report_source_hash ~ '^[0-9a-f]{64}$');
alter table public.parent_messages add constraint parent_messages_daily_report_shape_check check (
  (message_type = 'daily_report') = (session_checkin_id is not null)
  and (message_type = 'daily_report') = (daily_report_revision is not null)
  and (message_type = 'daily_report') = (daily_report_body_hash is not null)
);
create unique index parent_messages_daily_report_checkin_key on public.parent_messages (session_checkin_id)
  where message_type = 'daily_report';

create function private.daily_report_hash(p_text text)
returns text
language sql
immutable
set search_path = ''
as $$ select encode(sha256(convert_to(coalesce(p_text, ''), 'UTF8')), 'hex') $$;

-- Same rules as 20261115010000, plus: the check-in link is identity, the daily report body hash is
-- always derived from the body, and a body change must advance the integer revision.
create or replace function private.guard_parent_message()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.id := gen_random_uuid();
    new.created_at := now();
    new.updated_at := now();
    if new.message_type = 'daily_report' then
      new.daily_report_body_hash := private.daily_report_hash(new.rendered_body);
    end if;
    return new;
  end if;
  if new.student_id is distinct from old.student_id or new.guardian_id is distinct from old.guardian_id
     or new.attendance_id is distinct from old.attendance_id or new.message_type is distinct from old.message_type
     or new.idempotency_key is distinct from old.idempotency_key or new.template_code is distinct from old.template_code
     or new.recipient_phone_last4 is distinct from old.recipient_phone_last4 or new.created_at is distinct from old.created_at
     or new.session_checkin_id is distinct from old.session_checkin_id then
    raise exception 'parent message identity is immutable' using errcode = '42501';
  end if;
  if old.status not in ('draft', 'approved') and new.rendered_body is distinct from old.rendered_body then
    raise exception 'queued message body is immutable' using errcode = '23514';
  end if;
  if old.message_type = 'daily_report' then
    if old.status <> 'draft' and new.daily_report_revision is distinct from old.daily_report_revision then
      raise exception 'daily report revision is immutable after approval' using errcode = '23514';
    end if;
    if new.daily_report_revision is null or new.daily_report_revision < old.daily_report_revision then
      raise exception 'daily report revision cannot go backwards' using errcode = '23514';
    end if;
    if new.rendered_body is distinct from old.rendered_body and new.daily_report_revision <= old.daily_report_revision then
      raise exception 'daily report body change requires a new revision' using errcode = '23514';
    end if;
    new.daily_report_body_hash := private.daily_report_hash(new.rendered_body);
  end if;
  if new.status is distinct from old.status and not (
       (old.status = 'draft' and new.status in ('approved', 'queued', 'cancelled'))
    or (old.status = 'approved' and new.status in ('queued', 'cancelled'))
    or (old.status = 'queued' and new.status in ('sent', 'failed', 'cancelled'))
    or (old.status = 'sent' and new.status in ('delivered', 'failed'))
  ) then
    raise exception 'invalid parent message transition' using errcode = '23514';
  end if;
  if old.manual_followup_at is not null and (new.manual_followup_at, new.manual_followup_by, new.manual_followup_note)
       is distinct from (old.manual_followup_at, old.manual_followup_by, old.manual_followup_note) then
    raise exception 'manual follow-up is immutable' using errcode = '23514';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

-- The generic single-step approve (draft → queued) and the operations draft queue must never reach a
-- daily report: it moves only through the exact-revision approve → publish RPCs below.
create or replace function public.admin_approve_parent_message(p_message_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_admin() then raise exception 'admin required' using errcode = '42501'; end if;
  update public.parent_messages m
    set status = 'queued', approved_by = auth.uid(), approved_at = now(), queued_at = now()
    from public.message_templates t, private.parent_message_recipients r
    where m.id = p_message_id
      and m.status in ('draft', 'approved')
      and m.message_type not in ('makeup_offer', 'daily_report')
      and t.template_code = m.template_code
      and t.template_version = m.template_version
      and t.approved
      and r.message_id = m.id
      and btrim(r.phone) <> '';
  if not found then
    if exists (select 1 from public.parent_messages where id = p_message_id and status in ('draft', 'approved') and message_type not in ('makeup_offer', 'daily_report')) then
      raise exception 'approved current template and recipient snapshot required' using errcode = '23514';
    end if;
    raise exception 'parent message state changed' using errcode = '40001';
  end if;
end;
$$;

create or replace function private.is_draft_parent_message(p_message public.parent_messages)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$ select p_message.status in ('draft', 'approved') and p_message.message_type not in ('makeup_offer', 'daily_report') $$;

-- ── source facts and deterministic draft ────────────────────────────────────
-- Single-line public text: control characters collapse to a space.
create function private.daily_report_line_text(p_value text)
returns text
language sql
immutable
set search_path = ''
as $$ select nullif(btrim(regexp_replace(coalesce(p_value, ''), '[[:cntrl:]]+', ' ', 'g')), '') $$;

-- Narrow, review-only source facts: enums, dates and the allowed public candidate text. No blocked_note,
-- no notes, no names or phones. Latest intervention by (recorded_at, id); checkout by checkin_id.
create function private.daily_report_source(p_checkin_id uuid)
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
      select jsonb_build_object('actual_progress', private.daily_report_line_text(iv.actual_progress), 'redo_result', iv.redo_result,
        'next_first_action', private.daily_report_line_text(iv.next_first_action),
        'confirmed_homework', private.daily_report_line_text(iv.confirmed_homework), 'recorded_at', iv.recorded_at)
      from public.session_interventions iv where iv.checkin_id = c.id
      order by iv.recorded_at desc, iv.id desc limit 1
    ),
    'checkout', (
      select jsonb_build_object('goal_status', co.goal_status, 'redo_result', co.redo_result, 'next_problem_refs', co.next_problem_refs)
      from public.session_checkouts co where co.checkin_id = c.id
    )
  )
  from public.session_checkins c where c.id = p_checkin_id
$$;

create function private.daily_report_compose(p_checkin_id uuid)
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
  if v_iv ->> 'redo_result' in ('success', 'needs_help') then
    v_lines := v_lines || ('- 재풀이: ' || case v_iv ->> 'redo_result' when 'success' then '재풀이 성공' else '추가 도움 필요' end);
  elsif v_co ->> 'redo_result' in ('success', 'needs_help') then
    v_lines := v_lines || ('- 재풀이(학생 체크): ' || case v_co ->> 'redo_result' when 'success' then '혼자 풀었음' else '도움 필요' end);
  end if;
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

-- Editable body rules: CRLF → LF, trimmed, 1..1000 chars, no control characters except LF.
create function private.daily_report_clean_body(p_body text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v text := btrim(replace(replace(coalesce(p_body, ''), E'\r\n', E'\n'), E'\r', E'\n'), E' \n');
begin
  if v = '' or char_length(v) > 1000 then raise exception 'invalid daily report body: length' using errcode = '22023'; end if;
  if v ~ '[\x01-\x09\x0b-\x1f\x7f]' then raise exception 'invalid daily report body: control character' using errcode = '22023'; end if;
  return v;
end;
$$;

create function private.daily_report_require_admin()
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'admin required' using errcode = '42501'; end if;
end;
$$;

-- Explicit report evidence: identifiers, state, revision, hash and change flags only (no body, no phone).
create function private.daily_report_audit(p_message public.parent_messages, p_action text, p_event text, p_from_status text, p_body_changed boolean)
returns void
language sql
set search_path = ''
as $$
  insert into public.operations_audit (entity, entity_id, action, before_data, after_data, actor_id, actor_kind, occurred_at)
  values ('daily_report', p_message.id, p_action, null, jsonb_build_object(
    'event', p_event, 'checkin_id', p_message.session_checkin_id, 'student_id', p_message.student_id,
    'from_status', p_from_status, 'status', p_message.status, 'revision', p_message.daily_report_revision,
    'body_hash', p_message.daily_report_body_hash, 'body_changed', p_body_changed
  ), auth.uid(), 'admin', now())
$$;

create function private.daily_report_template_ready(p_message public.parent_messages)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce((select t.approved and t.template_version = p_message.template_version
                   from public.message_templates t where t.template_code = p_message.template_code), false)
$$;

create function private.daily_report_recipient_ready(p_message_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$ select exists (select 1 from private.parent_message_recipients r where r.message_id = p_message_id and btrim(r.phone) <> '') $$;

create function private.daily_report_source_changed(p_message public.parent_messages)
returns boolean
language sql
stable
set search_path = ''
as $$ select private.daily_report_hash(private.daily_report_compose(p_message.session_checkin_id)) is distinct from p_message.daily_report_source_hash $$;

create function private.daily_report_workbench(p_message_id uuid, p_result text)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'result', p_result, 'message_id', m.id, 'checkin_id', m.session_checkin_id, 'student_id', m.student_id,
    'student_label', st.name, 'lesson_date', c.lesson_date, 'status', m.status, 'revision', m.daily_report_revision,
    'body_hash', m.daily_report_body_hash, 'rendered_body', m.rendered_body,
    'recipient_label', m.recipient_label, 'recipient_phone_last4', m.recipient_phone_last4,
    'recipient_ready', private.daily_report_recipient_ready(m.id),
    'template_approved', private.daily_report_template_ready(m),
    'source_changed', m.status = 'draft' and private.daily_report_source_changed(m),
    'dry_run_expected', true, 'dry_run', m.dry_run,
    'approved_at', m.approved_at, 'queued_at', m.queued_at, 'sent_at', m.sent_at, 'delivered_at', m.delivered_at,
    'failed_at', m.failed_at, 'cancelled_at', m.cancelled_at,
    'source', private.daily_report_source(c.id)
  )
  from public.parent_messages m
  join public.students st on st.id = m.student_id
  join public.session_checkins c on c.id = m.session_checkin_id
  where m.id = p_message_id and m.message_type = 'daily_report'
$$;

create function private.daily_report_lock(p_message_id uuid)
returns public.parent_messages
language plpgsql
set search_path = ''
as $$
declare
  v public.parent_messages%rowtype;
begin
  select * into v from public.parent_messages where id = p_message_id and message_type = 'daily_report' for update;
  if v.id is null then raise exception 'daily report not found' using errcode = '23503'; end if;
  return v;
end;
$$;

-- ── admin RPCs ──────────────────────────────────────────────────────────────
create function public.admin_create_or_get_daily_report_draft(p_checkin_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_checkin public.session_checkins%rowtype;
  v_existing uuid;
  v_guardian public.guardians%rowtype;
  v_template public.message_templates%rowtype;
  v_digits text;
  v_body text;
  v_id uuid;
  v_row public.parent_messages%rowtype;
begin
  perform private.daily_report_require_admin();
  if p_checkin_id is null then raise exception 'check-in id required' using errcode = '22023'; end if;
  -- Serializes concurrent creates for this check-in; the partial unique index is the final guard.
  select * into v_checkin from public.session_checkins where id = p_checkin_id for update;
  if v_checkin.id is null then raise exception 'check-in not found' using errcode = '23503'; end if;
  select id into v_existing from public.parent_messages where message_type = 'daily_report' and session_checkin_id = v_checkin.id;
  if v_existing is not null then return private.daily_report_workbench(v_existing, 'existing'); end if;

  select * into v_guardian from public.guardians where student_id = v_checkin.student_id and is_primary;
  v_digits := regexp_replace(coalesce(v_guardian.phone, ''), '[^0-9]', '', 'g');
  if v_guardian.id is null or v_digits = '' then
    raise exception 'primary guardian phone required' using errcode = '23514';
  end if;
  select * into v_template from public.message_templates where message_type = 'daily_report';
  if v_template.template_code is null then raise exception 'message template missing' using errcode = '23503'; end if;
  v_body := private.daily_report_compose(v_checkin.id);

  insert into public.parent_messages (
    student_id, guardian_id, message_type, template_code, template_version, rendered_body, recipient_label,
    recipient_phone_last4, status, idempotency_key, session_checkin_id, daily_report_revision, daily_report_source_hash
  ) values (
    v_checkin.student_id, v_guardian.id, 'daily_report', v_template.template_code, v_template.template_version, v_body,
    v_guardian.name, right(v_digits, 4), 'draft', 'daily_report:' || v_checkin.id::text, v_checkin.id, 1,
    private.daily_report_hash(v_body)
  )
  on conflict do nothing
  returning * into v_row;
  if v_row.id is null then
    select id into v_existing from public.parent_messages where message_type = 'daily_report' and session_checkin_id = v_checkin.id;
    return private.daily_report_workbench(v_existing, 'existing');
  end if;
  insert into private.parent_message_recipients (message_id, phone) values (v_row.id, v_guardian.phone);
  perform private.daily_report_audit(v_row, 'INSERT', 'created', null, true);
  return private.daily_report_workbench(v_row.id, 'created');
end;
$$;

create function public.admin_update_daily_report_draft(p_message_id uuid, p_expected_revision integer, p_rendered_body text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_body text;
  v_row public.parent_messages%rowtype;
begin
  perform private.daily_report_require_admin();
  v_body := private.daily_report_clean_body(p_rendered_body);
  if p_expected_revision is null then raise exception 'expected revision required' using errcode = '22023'; end if;
  v_row := private.daily_report_lock(p_message_id);
  if v_row.status <> 'draft' then raise exception 'daily report state changed' using errcode = '40001'; end if;
  -- A retried save whose first attempt already committed converges on the same content.
  if v_row.rendered_body = v_body and v_row.daily_report_revision >= p_expected_revision then
    return private.daily_report_workbench(v_row.id, 'unchanged');
  end if;
  if v_row.daily_report_revision <> p_expected_revision then
    raise exception 'daily report revision changed' using errcode = '40001';
  end if;
  update public.parent_messages set rendered_body = v_body, daily_report_revision = daily_report_revision + 1
    where id = v_row.id returning * into v_row;
  perform private.daily_report_audit(v_row, 'UPDATE', 'edited', 'draft', true);
  return private.daily_report_workbench(v_row.id, 'saved');
end;
$$;

-- Explicit, operator-requested replacement of the draft body with a fresh assembly of the current
-- source. Never automatic: operator edits are only replaced through this call.
create function public.admin_regenerate_daily_report_draft(p_message_id uuid, p_expected_revision integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.parent_messages%rowtype;
  v_body text;
  v_hash text;
begin
  perform private.daily_report_require_admin();
  if p_expected_revision is null then raise exception 'expected revision required' using errcode = '22023'; end if;
  v_row := private.daily_report_lock(p_message_id);
  if v_row.status <> 'draft' then raise exception 'daily report state changed' using errcode = '40001'; end if;
  if v_row.daily_report_revision <> p_expected_revision then
    raise exception 'daily report revision changed' using errcode = '40001';
  end if;
  v_body := private.daily_report_compose(v_row.session_checkin_id);
  v_hash := private.daily_report_hash(v_body);
  if v_body = v_row.rendered_body and v_hash = v_row.daily_report_source_hash then
    return private.daily_report_workbench(v_row.id, 'unchanged');
  end if;
  update public.parent_messages
    set rendered_body = v_body, daily_report_revision = daily_report_revision + 1, daily_report_source_hash = v_hash
    where id = v_row.id returning * into v_row;
  perform private.daily_report_audit(v_row, 'UPDATE', 'regenerated', 'draft', true);
  return private.daily_report_workbench(v_row.id, 'regenerated');
end;
$$;

create function public.admin_daily_report_preview(p_message_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_row public.parent_messages%rowtype;
  v_name text;
begin
  perform private.daily_report_require_admin();
  select * into v_row from public.parent_messages where id = p_message_id and message_type = 'daily_report';
  if v_row.id is null then raise exception 'daily report not found' using errcode = '23503'; end if;
  select name into v_name from public.students where id = v_row.student_id;
  return jsonb_build_object(
    'message_id', v_row.id, 'checkin_id', v_row.session_checkin_id, 'student_label', v_name,
    'recipient_label', v_row.recipient_label, 'recipient_phone_last4', v_row.recipient_phone_last4,
    'recipient_ready', private.daily_report_recipient_ready(v_row.id),
    'rendered_body', v_row.rendered_body, 'revision', v_row.daily_report_revision, 'body_hash', v_row.daily_report_body_hash,
    'status', v_row.status, 'template_approved', private.daily_report_template_ready(v_row),
    'source_changed', v_row.status = 'draft' and private.daily_report_source_changed(v_row),
    'dry_run_expected', true
  );
end;
$$;

-- draft → approved for exactly the previewed (revision, body hash). Does not queue.
create function public.admin_approve_daily_report(p_message_id uuid, p_expected_revision integer, p_expected_body_hash text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.parent_messages%rowtype;
  v_exact boolean;
begin
  perform private.daily_report_require_admin();
  if p_expected_revision is null or p_expected_body_hash is null then
    raise exception 'expected revision and body hash required' using errcode = '22023';
  end if;
  v_row := private.daily_report_lock(p_message_id);
  v_exact := v_row.daily_report_revision = p_expected_revision and v_row.daily_report_body_hash = p_expected_body_hash;
  if v_row.status = 'approved' and v_exact then
    return jsonb_build_object('result', 'already_approved', 'message_id', v_row.id, 'status', v_row.status,
      'revision', v_row.daily_report_revision, 'body_hash', v_row.daily_report_body_hash);
  end if;
  if v_row.status <> 'draft' then raise exception 'daily report state changed' using errcode = '40001'; end if;
  if not v_exact then raise exception 'daily report revision changed' using errcode = '40001'; end if;
  if not private.daily_report_template_ready(v_row) then
    raise exception 'approved current template required' using errcode = '23514';
  end if;
  if not private.daily_report_recipient_ready(v_row.id) then
    raise exception 'recipient snapshot required' using errcode = '23514';
  end if;
  if private.daily_report_source_changed(v_row) then
    raise exception 'daily report source changed' using errcode = '40001';
  end if;
  update public.parent_messages set status = 'approved', approved_by = auth.uid(), approved_at = now()
    where id = v_row.id returning * into v_row;
  perform private.daily_report_audit(v_row, 'UPDATE', 'approved', 'draft', false);
  return jsonb_build_object('result', 'approved', 'message_id', v_row.id, 'status', v_row.status,
    'revision', v_row.daily_report_revision, 'body_hash', v_row.daily_report_body_hash);
end;
$$;

-- approved → queued for exactly the approved (revision, body hash). Marks the message dry-run; the
-- existing dispatcher (dry_run provider by default) is the only thing that ever delivers it.
create function public.admin_publish_daily_report(p_message_id uuid, p_expected_revision integer, p_expected_body_hash text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.parent_messages%rowtype;
  v_exact boolean;
begin
  perform private.daily_report_require_admin();
  if p_expected_revision is null or p_expected_body_hash is null then
    raise exception 'expected revision and body hash required' using errcode = '22023';
  end if;
  v_row := private.daily_report_lock(p_message_id);
  v_exact := v_row.daily_report_revision = p_expected_revision and v_row.daily_report_body_hash = p_expected_body_hash;
  if v_row.status in ('queued', 'sent', 'delivered', 'failed') and v_exact then
    return jsonb_build_object('result', 'already_published', 'message_id', v_row.id, 'status', v_row.status,
      'revision', v_row.daily_report_revision, 'body_hash', v_row.daily_report_body_hash, 'dry_run_expected', true);
  end if;
  if v_row.status <> 'approved' then raise exception 'daily report state changed' using errcode = '40001'; end if;
  if not v_exact then raise exception 'daily report revision changed' using errcode = '40001'; end if;
  if not private.daily_report_template_ready(v_row) then
    raise exception 'approved current template required' using errcode = '23514';
  end if;
  if not private.daily_report_recipient_ready(v_row.id) then
    raise exception 'recipient snapshot required' using errcode = '23514';
  end if;
  update public.parent_messages set status = 'queued', queued_at = now(), dry_run = true
    where id = v_row.id returning * into v_row;
  perform private.daily_report_audit(v_row, 'UPDATE', 'published', 'approved', false);
  return jsonb_build_object('result', 'published', 'message_id', v_row.id, 'status', v_row.status,
    'revision', v_row.daily_report_revision, 'body_hash', v_row.daily_report_body_hash, 'dry_run_expected', true);
end;
$$;

-- Per-card report state for the session queue (identifiers and state only).
create function public.admin_daily_report_queue_status(p_lesson_date date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_day date := coalesce(p_lesson_date, private.kst_date(now()));
begin
  perform private.daily_report_require_admin();
  return coalesce((
    select jsonb_agg(jsonb_build_object('checkin_id', c.id, 'message_id', m.id, 'status', m.status,
      'revision', m.daily_report_revision, 'dry_run', m.dry_run) order by c.id)
    from public.session_checkins c
    join public.parent_messages m on m.message_type = 'daily_report' and m.session_checkin_id = c.id
    where c.lesson_date = v_day
  ), '[]'::jsonb);
end;
$$;

-- ── privileges ──────────────────────────────────────────────────────────────
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.admin_create_or_get_daily_report_draft(uuid)',
    'public.admin_update_daily_report_draft(uuid, integer, text)',
    'public.admin_regenerate_daily_report_draft(uuid, integer)',
    'public.admin_daily_report_preview(uuid)',
    'public.admin_approve_daily_report(uuid, integer, text)',
    'public.admin_publish_daily_report(uuid, integer, text)',
    'public.admin_daily_report_queue_status(date)'
  ] loop
    execute 'revoke all on function ' || fn || ' from public';
    if exists (select 1 from pg_roles where rolname = 'anon') then execute 'revoke all on function ' || fn || ' from anon'; end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute 'revoke all on function ' || fn || ' from service_role'; end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'grant execute on function ' || fn || ' to authenticated'; end if;
  end loop;
  for fn in
    select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'private'
  loop
    execute 'revoke all on function ' || fn || ' from public';
    if exists (select 1 from pg_roles where rolname = 'anon') then execute 'revoke all on function ' || fn || ' from anon'; end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'revoke all on function ' || fn || ' from authenticated'; end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute 'revoke all on function ' || fn || ' from service_role'; end if;
  end loop;
end;
$$;
