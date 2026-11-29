-- Clear Progress, first slice: plan-completion growth points.
-- Additive only. Points are earned exclusively from teacher-confirmed published learning plans:
--   * daily_plan_complete  +20  every non-note item of the date's published plan is confirmed (once per plan/date)
--   * redo_success         +10  a redo item is confirmed (once per item)
--   * weekly_plan_complete +50  closed Asia/Seoul Mon–Sun week, >=1 planned day, all planned days complete
-- A student "submitted" state never earns points. Dwell/device time is not study time and is not used.
-- Browser roles never touch the ledger; students read a self-only SECURITY DEFINER summary.

create table public.growth_point_ledger (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.students(id) on delete restrict,
  rule_code text not null check (rule_code in ('daily_plan_complete', 'redo_success', 'weekly_plan_complete')),
  points integer not null,
  evidence_type text not null check (char_length(evidence_type) between 1 and 40),
  evidence_id text not null check (char_length(evidence_id) between 1 and 200),
  idempotency_key text not null unique check (char_length(idempotency_key) between 1 and 200),
  earned_on date not null,
  created_at timestamptz not null default now(),
  check ((rule_code, points) in (('daily_plan_complete', 20), ('redo_success', 10), ('weekly_plan_complete', 50)))
);
create index growth_point_ledger_student_idx on public.growth_point_ledger (student_id, created_at desc);

create function private.guard_growth_point_ledger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'growth_point_ledger is append-only' using errcode = '42501';
end;
$$;
create trigger guard_growth_point_ledger_rows before update or delete on public.growth_point_ledger
  for each row execute function private.guard_growth_point_ledger();
create trigger guard_growth_point_ledger_truncate before truncate on public.growth_point_ledger
  for each statement execute function private.guard_growth_point_ledger();

alter table public.growth_point_ledger enable row level security;
revoke all on table public.growth_point_ledger from public, anon, authenticated, service_role;

create function private.kst_today(p_now timestamptz)
returns date
language sql
stable
set search_path = ''
as $$
  select (p_now at time zone 'Asia/Seoul')::date
$$;

-- A published plan is daily-complete when it has >=1 non-note item and every non-note item is confirmed.
create function private.growth_plan_complete(p_plan_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.daily_learning_plan_items i where i.plan_id = p_plan_id and i.item_type <> 'note')
     and not exists (
       select 1 from public.daily_learning_plan_items i
       where i.plan_id = p_plan_id and i.item_type <> 'note' and i.teacher_status <> 'confirmed'
     )
$$;

create function private.award_growth_points(
  p_student_id uuid, p_rule_code text, p_points integer, p_evidence_type text, p_evidence_id text, p_key text, p_earned_on date
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  insert into public.growth_point_ledger (student_id, rule_code, points, evidence_type, evidence_id, idempotency_key, earned_on)
  values (p_student_id, p_rule_code, p_points, p_evidence_type, p_evidence_id, p_key, p_earned_on)
  on conflict (idempotency_key) do nothing;
  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;

create function private.process_growth_student_week(p_student_id uuid, p_week date, p_earned_on date)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_planned integer;
  v_complete boolean;
begin
  if p_week is null or p_earned_on <= p_week + 6 or p_earned_on - (p_week + 6) > 14 then return 0; end if;
  -- Serialize confirmations across different plan dates for the same student. This prevents two
  -- last confirmations on the deadline from each observing the other date as incomplete.
  perform 1 from public.students where id = p_student_id for update;
  select count(*)::integer, coalesce(bool_and(private.growth_plan_complete(p.id)), false)
    into v_planned, v_complete
  from public.daily_learning_plans p
  where p.student_id = p_student_id and p.status = 'published' and p.plan_date between p_week and p_week + 6
    and exists (select 1 from public.daily_learning_plan_items i where i.plan_id = p.id and i.item_type <> 'note');
  if v_planned = 0 or not v_complete then return 0; end if;
  return private.award_growth_points(
    p_student_id, 'weekly_plan_complete', 50, 'plan_week', p_week::text,
    'weekly-plan:' || p_student_id || ':' || p_week, p_earned_on);
end;
$$;

create function private.process_growth_week(p_week date, p_earned_on date)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_student uuid;
  v_awarded integer := 0;
begin
  if p_week is null or p_earned_on <= p_week + 6 or p_earned_on - (p_week + 6) > 14 then return 0; end if;
  for v_student in
    select distinct p.student_id
    from public.daily_learning_plans p
    where p.status = 'published' and p.plan_date between p_week and p_week + 6
      and exists (select 1 from public.daily_learning_plan_items i where i.plan_id = p.id and i.item_type <> 'note')
    order by p.student_id
  loop
    v_awarded := v_awarded + private.process_growth_student_week(v_student, p_week, p_earned_on);
  end loop;
  return v_awarded;
end;
$$;

-- Idempotent evaluation of one published plan: redo +10 per confirmed redo source, daily +20 once.
-- The plan row lock serializes concurrent confirmations of sibling items so the last confirmer
-- (whose fresh statement snapshot sees every committed sibling) awards the daily bonus.
create function private.award_plan_growth(p_plan_id uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_plan public.daily_learning_plans%rowtype;
  v_today date := private.kst_today(now());
  v_plan_week date;
  v_awarded integer := 0;
  v_item record;
begin
  select * into v_plan from public.daily_learning_plans where id = p_plan_id;
  if v_plan.id is null then return 0; end if;
  -- Match publish's student→plan lock order and serialize confirmations across this student's dates.
  perform 1 from public.students where id = v_plan.student_id for update;
  select * into v_plan from public.daily_learning_plans where id = p_plan_id for update;
  if v_plan.id is null or v_plan.status <> 'published' then return 0; end if;
  for v_item in
    select i.id, i.source_id from public.daily_learning_plan_items i
    where i.plan_id = p_plan_id and i.item_type = 'redo' and i.teacher_status = 'confirmed'
  loop
    v_awarded := v_awarded + private.award_growth_points(
      v_plan.student_id, 'redo_success', 10, 'daily_learning_plan_item', v_item.id::text,
      case
        when v_item.source_id ~ '^feedback_item:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then 'redo-source:' || v_plan.student_id || ':' || v_item.source_id
        else 'redo:plan-item:' || v_item.id
      end,
      v_today);
  end loop;
  if private.growth_plan_complete(p_plan_id) and not exists (
    -- One daily bonus per plan date: a republished revision of an already-awarded date earns nothing more.
    select 1 from public.growth_point_ledger l
    join public.daily_learning_plans p on p.id::text = l.evidence_id
    where l.rule_code = 'daily_plan_complete' and l.student_id = v_plan.student_id
      and p.plan_date = v_plan.plan_date and p.id <> v_plan.id
  ) then
    v_awarded := v_awarded + private.award_growth_points(
      v_plan.student_id, 'daily_plan_complete', 20, 'daily_learning_plan', v_plan.id::text, 'daily-plan:' || v_plan.id, v_today);
  end if;
  -- A late confirmation rechecks its closed week immediately. This preserves the full
  -- Sunday+14 KST deadline instead of waiting for the next 00:10 cron tick on day 15.
  v_plan_week := v_plan.plan_date - (extract(isodow from v_plan.plan_date)::integer - 1);
  v_awarded := v_awarded + private.process_growth_student_week(v_plan.student_id, v_plan_week, v_today);
  return v_awarded;
end;
$$;

create function private.on_learning_item_confirmed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.award_plan_growth(new.plan_id);
  return null;
end;
$$;
create trigger award_growth_on_item_confirmed after update of teacher_status on public.daily_learning_plan_items
  for each row when (old.teacher_status = 'pending' and new.teacher_status = 'confirmed')
  execute function private.on_learning_item_confirmed();

-- Weekly +50: only closed Asia/Seoul Mon–Sun weeks, recalculated for 14 days after the week's
-- Sunday so late teacher confirmations still count. The open week is never processed.
-- A planned day is a date with a published plan holding >=1 non-note item; every planned day
-- of the week must be daily-complete and the week needs >=1 planned day.
create function private.process_weekly_growth(p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_today date := private.kst_today(p_now);
  v_current_week date := v_today - (extract(isodow from v_today)::integer - 1);
  v_week date;
  v_awarded integer := 0;
  v_weeks jsonb := '[]'::jsonb;
begin
  for v_week in
    select w::date from generate_series(v_current_week - 14, v_current_week - 7, interval '7 days') as w
    where v_today - (w::date + 6) <= 14
    order by 1
  loop
    v_weeks := v_weeks || to_jsonb(v_week::text);
    v_awarded := v_awarded + private.process_growth_week(v_week, v_today);
  end loop;
  return jsonb_build_object('awarded', v_awarded, 'weeks', v_weeks, 'today', v_today);
end;
$$;

create function public.service_growth_weekly_tick()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.process_weekly_growth(now());
end;
$$;

-- Planned days (published plan with >=1 non-note item) of one student in a date range.
create function private.growth_plan_days(p_student_id uuid, p_from date, p_to date)
returns table (plan_date date, complete boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select p.plan_date, private.growth_plan_complete(p.id)
  from public.daily_learning_plans p
  where p.student_id = p_student_id and p.status = 'published' and p.plan_date between p_from and p_to
    and exists (select 1 from public.daily_learning_plan_items i where i.plan_id = p.id and i.item_type <> 'note')
$$;

-- Self-only, read-only growth summary. Never returns identifiers of any student or ledger row.
-- Growth stage is separate from points:
--   start  = at least one teacher-confirmed complete plan day ever
--   steady = in the last 4 weeks (today-27 .. today) >=2 planned days and >=70% complete;
--            today's plan counts only once it is complete, so an in-progress day never lowers the rate.
create function public.student_growth_summary()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_student uuid;
  v_today date := private.kst_today(now());
  v_week_start date;
  v_thresholds integer[] := array[0, 120, 300, 550, 850, 1250, 1750, 2400];
  v_plan_id uuid;
  v_today_plan jsonb;
  v_planned integer;
  v_completed integer;
  v_total integer;
  v_by_rule jsonb;
  v_level integer;
  v_recent_planned integer;
  v_recent_completed integer;
  v_completed_total integer;
  v_stage text;
begin
  if auth.uid() is null then raise exception 'login required' using errcode = '42501'; end if;
  v_student := private.student_for_current_user();
  if v_student is null then return jsonb_build_object('status', 'unlinked'); end if;
  v_week_start := v_today - (extract(isodow from v_today)::integer - 1);

  select p.id into v_plan_id from public.daily_learning_plans p
    where p.student_id = v_student and p.plan_date = v_today and p.status = 'published';
  select jsonb_build_object(
      'has_plan', v_plan_id is not null,
      'total', count(*) filter (where i.id is not null),
      'confirmed', count(*) filter (where i.teacher_status = 'confirmed'),
      'submitted', count(*) filter (where i.student_status = 'submitted' and i.teacher_status <> 'confirmed'))
    into v_today_plan
    from (select 1) as one
    left join public.daily_learning_plan_items i on i.plan_id = v_plan_id and i.item_type <> 'note';

  select count(*), count(*) filter (where d.complete) into v_planned, v_completed
    from private.growth_plan_days(v_student, v_week_start, v_week_start + 6) d;

  select coalesce(sum(l.points), 0)::integer,
         jsonb_build_object(
           'daily_plan_complete', coalesce(sum(l.points) filter (where l.rule_code = 'daily_plan_complete'), 0),
           'redo_success', coalesce(sum(l.points) filter (where l.rule_code = 'redo_success'), 0),
           'weekly_plan_complete', coalesce(sum(l.points) filter (where l.rule_code = 'weekly_plan_complete'), 0))
    into v_total, v_by_rule
    from public.growth_point_ledger l where l.student_id = v_student;
  select count(*)::integer into v_level from unnest(v_thresholds) t where t <= v_total;

  select count(*) filter (where d.complete) into v_completed_total
    from private.growth_plan_days(v_student, '-infinity'::date, v_today) d;
  select count(*) filter (where d.plan_date < v_today or d.complete), count(*) filter (where d.complete)
    into v_recent_planned, v_recent_completed
    from private.growth_plan_days(v_student, v_today - 27, v_today) d;
  v_stage := case
    when v_recent_planned >= 2 and v_recent_completed * 10 >= v_recent_planned * 7 then 'steady'
    when v_completed_total >= 1 then 'start'
    else 'none' end;

  return jsonb_build_object(
    'status', 'ready',
    'today', v_today,
    'week_start', v_week_start,
    'week_end', v_week_start + 6,
    'planned_days', v_planned,
    'completed_days', v_completed,
    'today_plan', v_today_plan,
    'total_points', v_total,
    'points_by_rule', v_by_rule,
    'avatar_level', v_level,
    'level_floor', v_thresholds[v_level],
    'next_level_at', case when v_level < 8 then v_thresholds[v_level + 1] end,
    'next_level_points', case when v_level < 8 then v_thresholds[v_level + 1] - v_total end,
    'growth_stage', jsonb_build_object(
      'current', v_stage,
      'completed_days_total', v_completed_total,
      'recent_planned_days', v_recent_planned,
      'recent_completed_days', v_recent_completed),
    'recent', coalesce((
      select jsonb_agg(jsonb_build_object('rule_code', r.rule_code, 'points', r.points, 'earned_on', r.earned_on, 'created_at', r.created_at)
                       order by r.created_at desc, r.idempotency_key desc)
      from (
        select l.rule_code, l.points, l.earned_on, l.created_at, l.idempotency_key
        from public.growth_point_ledger l where l.student_id = v_student
        order by l.created_at desc, l.idempotency_key desc limit 10
      ) r), '[]'::jsonb)
  );
end;
$$;

-- ── grants ──────────────────────────────────────────────────────────────────
-- Supabase default privileges grant new public functions to anon/authenticated/service_role,
-- so every boundary is stated explicitly.
revoke all on function public.student_growth_summary() from public, anon, authenticated, service_role;
grant execute on function public.student_growth_summary() to authenticated;
revoke all on function public.service_growth_weekly_tick() from public, anon, authenticated, service_role;
grant execute on function public.service_growth_weekly_tick() to service_role;

-- Keep helper/trigger functions unreachable even when Supabase default privileges grant
-- newly-created functions directly to API roles. Scope this to this migration's functions so
-- existing private service helpers keep their prior grants unchanged.
revoke all on function private.guard_growth_point_ledger() from public, anon, authenticated, service_role;
revoke all on function private.kst_today(timestamptz) from public, anon, authenticated, service_role;
revoke all on function private.growth_plan_complete(uuid) from public, anon, authenticated, service_role;
revoke all on function private.award_growth_points(uuid, text, integer, text, text, text, date) from public, anon, authenticated, service_role;
revoke all on function private.process_growth_student_week(uuid, date, date) from public, anon, authenticated, service_role;
revoke all on function private.process_growth_week(date, date) from public, anon, authenticated, service_role;
revoke all on function private.award_plan_growth(uuid) from public, anon, authenticated, service_role;
revoke all on function private.on_learning_item_confirmed() from public, anon, authenticated, service_role;
revoke all on function private.process_weekly_growth(timestamptz) from public, anon, authenticated, service_role;
revoke all on function private.growth_plan_days(uuid, date, date) from public, anon, authenticated, service_role;

-- ── pg_cron weekly growth tick ──────────────────────────────────────────────
-- Same guarded pattern as 20261115050000: databases without pg_cron (local PGlite tests) skip
-- this block; install/schedule failures still fail the migration. 15:10 UTC = 00:10 KST daily,
-- so a week is processed right after it closes and re-checked daily for 14 days.
do $$
declare
  v_available boolean := false;
begin
  begin
    v_available := exists (select 1 from pg_available_extensions where name = 'pg_cron');
  exception when others then
    v_available := false;
  end;
  if not v_available then
    raise notice 'pg_cron unavailable; growth weekly tick must be triggered externally';
    return;
  end if;
  execute 'create extension if not exists pg_cron with schema pg_catalog';
  execute 'select cron.unschedule(jobid) from cron.job where jobname = ''sequence-growth-weekly-tick''';
  execute 'select cron.schedule(''sequence-growth-weekly-tick'', ''10 15 * * *'', ''select public.service_growth_weekly_tick()'')';
end;
$$;
