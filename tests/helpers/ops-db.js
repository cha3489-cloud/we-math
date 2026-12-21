import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { attendanceVerifier } from '../../supabase/functions/attendance-code/domain.ts';

// Test-only HMAC key. The database never sees it: PGlite tests store and look up
// precomputed verifiers exactly like the Edge Function does in production.
const TEST_HMAC_KEY = 'pglite-test-only-hmac-key-not-a-real-secret';
export const testVerifier = (code) => attendanceVerifier(TEST_HMAC_KEY, code);

let codeCounter = 0;
// Simulates the Edge Function issue path. New migration chains use the atomic private-value RPC;
// focused legacy-core tests still exercise the original verifier-only function.
export async function issueTestCode(db, studentId, code = String(400000 + (codeCounter += 7919) % 500000).padStart(6, '0')) {
  const verifier = await testVerifier(code);
  const hasRetrieval = (await db.query(`select to_regprocedure('public.service_issue_attendance_code(uuid,uuid,text,text)') is not null as ok`)).rows[0].ok;
  if (hasRetrieval) {
    await db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [ADMIN, studentId, verifier, code]);
  } else {
    await db.query(`select public.admin_store_attendance_code_verifier($1, $2)`, [studentId, verifier]);
  }
  return code;
}

// import.meta.dirname (not import.meta.url) so the jsdom environment also reads from disk.
const migrations = new URL('../../supabase/migrations/', `file://${import.meta.dirname}/`);
export const ADMIN = '00000000-0000-0000-0000-0000000000a1';
export const STUDENT_PROFILE = '00000000-0000-0000-0000-0000000000b1';
export const OTHER_PROFILE = '00000000-0000-0000-0000-0000000000b2';

// Production objects older than the attendance base that later migrations alter
// (20261205000000 adds the consultation-intake payload fingerprint binding).
export const PREREQUISITES = ['20260804045106_consultation_intake_rate_limit.sql'];

export const CHAIN = [
  '20261028000000_attendance_makeup_operations.sql',
  '20261031010000_student_registry.sql',
  '20261114000000_attendance_student_registry_alignment.sql',
];

// Supabase grants new public tables, sequences and functions created by the migration role directly
// to anon, authenticated and service_role (ALTER DEFAULT PRIVILEGES), so a `revoke ... from public`
// alone leaves them reachable in production. `supabaseDefaultPrivileges` reproduces that before the
// chain runs so catalog tests see the real grants.
export async function createOpsDb(extra = [], { supabaseDefaultPrivileges = false, pglite = undefined } = {}) {
  const db = new PGlite(pglite);
  await db.exec(`create role authenticated; create role anon; create role service_role;`);
  // PGlite 0.3 does not bundle pgcrypto. Production Supabase does, so provide only the
  // fully-qualified random-byte primitive used by the migration. Three core UUIDv4 values
  // are test entropy; this shim is never shipped or used as production token generation.
  await db.exec(`
    create schema extensions;
    create function extensions.gen_random_bytes(p_length integer) returns bytea language plpgsql volatile set search_path = '' as $$
    begin
      if p_length < 1 or p_length > 32 then raise exception 'test random length out of range'; end if;
      return substring(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text || gen_random_uuid()::text, 'UTF8')) from 1 for p_length);
    end;
    $$;
  `);
  if (supabaseDefaultPrivileges) {
    await db.exec(`
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
      alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    `);
  }
  await db.exec(`
    create schema auth;
    create table public.profiles (id uuid primary key, name text, suspended_at timestamptz, must_change_pin boolean not null default false);
    insert into public.profiles (id, name) values
      ('${ADMIN}', '관리자'), ('${STUDENT_PROFILE}', '학생계정'), ('${OTHER_PROFILE}', '다른계정');
    create table public.user_roles (user_id uuid primary key references public.profiles(id), role text not null);
    insert into public.user_roles (user_id, role) values
      ('${ADMIN}', 'admin'), ('${STUDENT_PROFILE}', 'student'), ('${OTHER_PROFILE}', 'student');
    create function public.is_admin() returns boolean language sql stable as $$
      select coalesce(current_setting('test.admin', true), 'on') = 'on'
    $$;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(coalesce(current_setting('test.uid', true), '${ADMIN}'), '')::uuid
    $$;
    grant usage on schema public to anon, authenticated, service_role;
    grant usage on schema auth to anon, authenticated, service_role;
    grant execute on function public.is_admin() to anon, authenticated, service_role;
    grant execute on function auth.uid() to anon, authenticated, service_role;

    -- Student-portal homework/review source tables, column-for-column with
    -- 20260724000000_student_portal_mvp.sql, 20260726000000_portal_review_v2.sql and
    -- 20260726010000_portal_operational_hardening.sql. Storage-dependent submission
    -- triggers and portal RLS policies are omitted: tests seed rows as the owner and
    -- API roles get no direct grants, exactly as the generator only reads them as definer.
    create type public.submission_status as enum ('submitted', 'needs_revision', 'completed');
    create table public.assignments (
      id uuid primary key default gen_random_uuid(), student_id uuid not null references public.profiles(id) on delete cascade,
      created_by uuid not null references public.profiles(id), title text not null check (char_length(title) between 1 and 120),
      description text not null default '', due_at timestamptz, attachment_paths text[] not null default '{}',
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );
    create table public.submissions (
      id uuid primary key default gen_random_uuid(), assignment_id uuid not null references public.assignments(id) on delete cascade,
      student_id uuid not null references public.profiles(id) on delete cascade, attempt_no integer not null check (attempt_no > 0),
      status public.submission_status not null default 'submitted', body text not null default '', file_paths text[] not null default '{}',
      submitted_at timestamptz not null default now(), reviewed_at timestamptz, unique (assignment_id, attempt_no),
      check (body <> '' or cardinality(file_paths) > 0)
    );
    create table public.feedback (
      id uuid primary key default gen_random_uuid(), submission_id uuid not null unique references public.submissions(id) on delete cascade,
      author_id uuid not null references public.profiles(id), body text not null check (char_length(body) between 1 and 4000), created_at timestamptz not null default now(),
      auto_composed boolean
    );
    create table public.feedback_items (
      id uuid primary key default gen_random_uuid(),
      feedback_id uuid not null references public.feedback(id) on delete cascade,
      problem_ref text not null check (char_length(problem_ref) between 1 and 40),
      review_tag text not null check (review_tag in
        ('풀이 시작 보완','조건·문제 이해 확인','개념 연결 보완','계산·부호 확인','풀이 마무리·검산')),
      comment text not null default '' check (char_length(comment) <= 1000),
      redo_required boolean not null default false,
      created_at timestamptz not null default now()
    );
    -- Student questions, column-for-column with 20260823000000_student_questions.sql
    -- (storage/answer-attachment objects and portal policies omitted; API roles get no direct grants here).
    create type public.question_status as enum ('open', 'answered', 'closed');
    create table public.questions (
      id uuid primary key default gen_random_uuid(),
      student_id uuid not null references public.profiles(id) on delete cascade,
      assignment_id uuid references public.assignments(id) on delete set null,
      category text not null, body text not null, status public.question_status not null default 'open',
      created_at timestamptz not null default now(), answered_at timestamptz, answered_by uuid references public.profiles(id),
      answer_body text, closed_at timestamptz,
      check (btrim(body) <> ''), check (char_length(body) <= 1000)
    );
    alter table public.questions enable row level security;
    revoke all on table public.questions from public, anon, authenticated;
    alter table public.assignments enable row level security;
    alter table public.submissions enable row level security;
    alter table public.feedback enable row level security;
    alter table public.feedback_items enable row level security;
    revoke all on table public.assignments, public.submissions, public.feedback, public.feedback_items from public, anon, authenticated;
  `);
  for (const file of [...PREREQUISITES, ...CHAIN, ...extra]) {
    await db.exec(await readFile(new URL(file, migrations), 'utf8'));
  }
  return db;
}

export async function asActor(db, { uid = ADMIN, admin = true } = {}) {
  await db.exec(`select set_config('test.uid', '${uid ?? ''}', false), set_config('test.admin', '${admin ? 'on' : 'off'}', false)`);
}

export async function seedClass(db, { name = '가나다', capacity = 8 } = {}) {
  await asActor(db);
  const student = (await db.query(`select public.admin_create_student($1, '중2', '', 'active', true, '보호자', '010-0000-0000') as id`, [name])).rows[0].id;
  const course = (await db.query(`insert into public.courses (name, is_test_data) values ($1, true) returning id`, ['과정-' + name + '-' + Math.random()])).rows[0].id;
  const group = (await db.query(`insert into public.class_groups (course_id, name, is_test_data) values ($1, '반A', true) returning id`, [course])).rows[0].id;
  await db.query(`insert into public.enrollments (student_id, course_id, class_group_id) values ($1, $2, $3)`, [student, course, group]);
  return { student, course, group, capacity };
}

// Under the jsdom test environment PGlite cannot locate its own assets (import.meta.url is not a
// file: URL), so jsdom tests pass them explicitly: createOpsDb(chain, { pglite: await pgliteAssets() }).
export async function pgliteAssets() {
  const dist = new URL('../../node_modules/@electric-sql/pglite/dist/', `file://${import.meta.dirname}/`);
  const [wasm, data] = await Promise.all([readFile(new URL('pglite.wasm', dist)), readFile(new URL('pglite.data', dist))]);
  return { wasmModule: await WebAssembly.compile(wasm), fsBundle: new Blob([data]) };
}

// seedClass registers 가상 테스트 (is_test_data) students. Tests about the real operational
// population flip them to real rows (owner connection, registry triggers bypassed for the fixture).
export async function markStudentsReal(db) {
  await db.exec(`set session_replication_role = replica`);
  try {
    await db.exec(`update public.students set is_test_data = false`);
  } finally {
    await db.exec(`set session_replication_role = origin`);
  }
}

export const OPS_MIGRATIONS = [
  '20261115000000_kiosk_attendance_core.sql',
  '20261115010000_parent_message_outbox.sql',
  '20261115020000_daily_learning_plans.sql',
  '20261115030000_makeup_offers.sql',
  '20261115040000_admin_operations_snapshot.sql',
  '20261115050000_recurring_schedules_operations_tick.sql',
  '20261115060000_learning_plan_autogeneration.sql',
  '20261115070000_learning_device_sessions.sql',
  '20261116000000_session_pilot.sql',
  '20261205000000_admissions_enrollment.sql',
  '20261206000000_student_360_detail.sql',
  '20261207000000_daily_report.sql',
  '20261208000000_student_guardian_records.sql',
  '20261208500000_consultation_schedule_planner.sql',
  '20261209000000_attendance_auto_kiosk.sql',
  '20261209010000_pause_redo_reporting.sql',
  '20261210000000_individual_attendance_sessions.sql',
  '20261211000000_solapi_alimtalk_adapter.sql',
  '20261212000000_admin_attendance_code_retrieval.sql',
  '20261213000000_individual_recurring_schedules.sql',
  '20261214000000_admin_home_snapshot_v1.sql',
  '20261218000000_planner_registered_students.sql',
  '20261219000000_consultation_schedule_page_v1.sql',
  '20261220000000_register_inquiry_individual.sql',
  '20261221000000_archive_assignments.sql',
];
