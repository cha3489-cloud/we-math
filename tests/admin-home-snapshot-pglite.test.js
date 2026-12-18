import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsDb, asActor, OPS_MIGRATIONS, ADMIN, STUDENT_PROFILE, seedClass } from './helpers/ops-db.js';
import { buildOperationsBuckets } from '../src/portal/operations-dashboard.js';
import { isActiveStudentAssignment, summarizeAdminWorkflows } from '../src/portal/domain.js';
import { parseAdminHomeSnapshot } from '../src/portal/admin-home-snapshot.js';

// Admin Home canonical snapshot: one admin-only, versioned, PII-free RPC over the full real
// migration chain. Rows are seeded straight into the real tables (triggers off) so each metric can
// be pinned at an injected instant through the private, time-parameterised implementation.
const MIGRATION = '20261214000000_admin_home_snapshot_v1.sql';

let db;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
const snapshotAt = async (at) => (await one(`select private.admin_home_snapshot_for($1::timestamptz) as v`, [at])).v;

// The exact, ordered metric identities of contract admin_home_snapshot.v1. `unlinked` is an integer
// only for account-linked domains (assignments/questions reach students through
// students.account_profile_id) and null for registry-keyed domains.
const METRIC_KEYS = [
  'students_active', 'students_paused', 'students_returning', 'students_withdrawn',
  'sessions_today',
  'attendance_missing_today', 'attendance_missing_older', 'attendance_missing',
  'checkout_needed_today', 'checkout_needed_older', 'checkout_needed',
  'assignments_principal_check', 'assignments_submitted', 'assignments_needs_revision', 'assignments_overdue',
  'questions_open', 'students_needing_action',
];
const ACCOUNT_LINKED = new Set(['assignments_principal_check', 'assignments_submitted', 'assignments_needs_revision', 'assignments_overdue', 'questions_open', 'students_needing_action']);

// Every describe block gets its own database so seeded rows never leak between populations.
function useFreshDb() {
  beforeAll(async () => {
    // The migration is part of the canonical chain (order guarded by operations-migration-chain-pglite);
    // later planner-only migrations may follow it.
    expect(OPS_MIGRATIONS).toContain(MIGRATION);
    db = await createOpsDb(OPS_MIGRATIONS, { supabaseDefaultPrivileges: true });
    await asActor(db);
  }, 120_000);
  afterAll(async () => { if (db) await db.close(); db = null; });
}

// ── seeding (owner connection, triggers off, real tables and constraints) ───────────────────
const SECRET = '비밀카나리아';
const PHONE = '010-4321-8765';
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let seq = 0;
const raw = async (sql, params = []) => {
  await db.exec(`set session_replication_role = replica`);
  try { return (await db.query(sql, params)).rows; } finally { await db.exec(`set session_replication_role = origin`); }
};
async function profile(name, { suspended = false } = {}) {
  const id = uuid(500000 + (seq += 1));
  await db.query(`insert into public.profiles (id, name, suspended_at) values ($1, $2, $3)`, [id, name, suspended ? '2026-01-01T00:00:00Z' : null]);
  return id;
}
async function student(name, { status = 'active', test = false, account = null } = {}) {
  const id = (await raw(`insert into public.students (name, status, is_test_data, account_profile_id, note, created_by, updated_by)
    values ($1, $2, $3, $4, $5, $6, $6) returning id`, [name, status, test, account, `메모 ${SECRET} ${PHONE}`, ADMIN]))[0].id;
  await raw(`insert into public.guardians (student_id, name, phone, created_by, updated_by) values ($1, $2, $3, $4, $4)`, [id, `보호자 ${SECRET}`, PHONE, ADMIN]);
  return id;
}

async function classGroup() {
  const course = (await raw(`insert into public.courses (name, created_by, updated_by) values ($1, $2, $2) returning id`, [`과정-${seq += 1}`, ADMIN]))[0].id;
  return (await raw(`insert into public.class_groups (course_id, name, created_by, updated_by) values ($1, 'A반', $2, $2) returning id`, [course, ADMIN]))[0].id;
}
async function session(startsAt, endsAt, { group = null, individual = null, status = 'scheduled', missingAfter = 15 } = {}) {
  return (await raw(`insert into public.class_sessions (class_group_id, individual_student_id, starts_at, ends_at, status, late_after_minutes, missing_after_minutes, created_by, updated_by)
    values ($1, $2, $3, $4, $5, least(15, $6::integer), $6, $7, $7) returning id`,
  [individual ? null : (group || await classGroup()), individual, startsAt, endsAt, status, missingAfter, ADMIN]))[0].id;
}
async function attend(studentId, sessionId, { status = 'scheduled', checkedIn = null, checkedOut = null } = {}) {
  return (await raw(`insert into public.attendance_records (student_id, class_session_id, scheduled_at, status, checked_in_at, checked_out_at,
      check_in_source, checkout_source, note, created_by, updated_by)
    select $1, s.id, s.starts_at, $3, $4::timestamptz, $5::timestamptz,
      case when $4::timestamptz is null then null else 'kiosk' end, case when $5::timestamptz is null then null else 'kiosk' end, $6, $7, $7
    from public.class_sessions s where s.id = $2 returning id`,
  [studentId, sessionId, status, checkedIn, checkedOut, `출결 메모 ${SECRET}`, ADMIN]))[0].id;
}
const followup = (attendanceId, kind) => raw(`insert into public.attendance_followups (attendance_id, kind) values ($1, $2)`, [attendanceId, kind]);
const lateException = (attendanceId) => raw(`insert into public.attendance_exceptions (attendance_id, student_id, class_session_id, exception_type, expected_arrival_at, internal_note, status, created_by, updated_by)
  select r.id, r.student_id, r.class_session_id, 'expected_late', s.starts_at + interval '20 minutes', $2, 'active', $3, $3
  from public.attendance_records r join public.class_sessions s on s.id = r.class_session_id where r.id = $1`, [attendanceId, `사유 ${SECRET}`, ADMIN]);

// attempts: latest-last list of submission statuses, e.g. ['needs_revision', 'submitted'].
async function assignment(profileId, { due = null, attempts = [] } = {}) {
  const id = (await raw(`insert into public.assignments (student_id, created_by, title, description, due_at) values ($1, $2, $3, $4, $5) returning id`,
    [profileId, ADMIN, `과제 ${SECRET}`, `설명 ${SECRET}`, due]))[0].id;
  for (const [index, status] of attempts.entries()) {
    await raw(`insert into public.submissions (assignment_id, student_id, attempt_no, status, body, submitted_at) values ($1, $2, $3, $4, $5, $6)`,
      [id, profileId, index + 1, status, `풀이 본문 ${SECRET}`, `2026-12-0${index + 1}T01:00:00Z`]);
  }
  return id;
}
const question = (profileId, status = 'open') => raw(`insert into public.questions (student_id, category, body, status) values ($1, '기타', $2, $3)`,
  [profileId, `질문 본문 ${SECRET} ${PHONE}`, status]);

// One metric as [count, excluded_test, unlinked].
const metricsOf = (snap) => Object.fromEntries(snap.metrics.map((m) => [m.key, [m.count, m.excluded_test, m.unlinked]]));

describe('admin_home_snapshot_v1 — authorization and catalog', () => {
  useFreshDb();

  it('is a SECURITY DEFINER RPC with an empty search_path, executable only by authenticated', async () => {
    await asActor(db);
    const fns = await all(`select p.proname, p.prosecdef, array_to_string(p.proconfig, ',') as cfg, pg_get_function_identity_arguments(p.oid) as args,
        p.provolatile as vol,
        has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as auth,
        has_function_privilege('service_role', p.oid, 'execute') as svc, has_function_privilege('public', p.oid, 'execute') as pub
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'admin_home_snapshot%' order by 1`);
    expect(fns.map((f) => [f.proname, f.args, f.prosecdef, f.anon, f.auth, f.svc, f.pub])).toEqual([
      ['admin_home_snapshot_v1', '', true, false, true, false, false],
    ]);
    expect(fns[0].cfg).toMatch(/search_path=""/);
  });

  it('exposes the as-of today-operations wrappers only to authenticated admins', async () => {
    await asActor(db);
    const fns = await all(`select p.proname, p.prosecdef, array_to_string(p.proconfig, ',') as cfg, pg_get_function_identity_arguments(p.oid) as args,
        has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as auth,
        has_function_privilege('service_role', p.oid, 'execute') as svc, has_function_privilege('public', p.oid, 'execute') as pub
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname in ('admin_today_operations_v1', 'admin_operations_queue_page_v1') order by p.proname`);
    expect(fns.map((fn) => [fn.proname, fn.args, fn.prosecdef, fn.anon, fn.auth, fn.svc, fn.pub])).toEqual([
      ['admin_operations_queue_page_v1', 'p_queue text, p_cursor text, p_as_of timestamp with time zone', true, false, true, false, false],
      ['admin_today_operations_v1', 'p_as_of timestamp with time zone', true, false, true, false, false],
    ]);
    for (const fn of fns) expect(fn.cfg).toMatch(/search_path=""/);
    for (const actor of [{ uid: STUDENT_PROFILE, admin: false }, { uid: null, admin: false }]) {
      await asActor(db, actor);
      for (const sql of [
        `select public.admin_today_operations_v1('2026-12-08T08:00:00Z')`,
        `select public.admin_operations_queue_page_v1('unresolved_sessions', 'cursor', '2026-12-08T08:00:00Z')`,
      ]) {
        const error = await db.query(sql).then(() => null, (e) => e);
        expect(error?.code).toBe('42501');
      }
    }
  });

  it('keeps the time-parameterised private implementation unreachable by every API role', async () => {
    const helpers = await all(`select p.proname, p.prosecdef, array_to_string(p.proconfig, ',') as cfg,
        has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as auth,
        has_function_privilege('service_role', p.oid, 'execute') as svc, has_function_privilege('public', p.oid, 'execute') as pub
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'private' and p.proname like 'admin_home_snapshot%' order by 1`);
    expect(helpers.map((h) => h.proname)).toEqual(['admin_home_snapshot_for']);
    for (const h of helpers) {
      expect([h.anon, h.auth, h.svc, h.pub], h.proname).toEqual([false, false, false, false]);
      expect(h.cfg, h.proname).toMatch(/search_path=""/);
    }
  });

  it('keeps the redefined today-operations helpers private, definer and search_path-pinned', async () => {
    const helpers = await all(`select p.proname, p.prosecdef, array_to_string(p.proconfig, ',') as cfg,
        has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as auth,
        has_function_privilege('service_role', p.oid, 'execute') as svc, has_function_privilege('public', p.oid, 'execute') as pub
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'private' and p.proname in ('operations_session_json', 'operations_queue_counts') order by 1`);
    expect(helpers.map((h) => [h.proname, h.prosecdef, h.anon, h.auth, h.svc, h.pub])).toEqual([
      ['operations_queue_counts', true, false, false, false, false],
      ['operations_session_json', true, false, false, false, false],
    ]);
    for (const h of helpers) expect(h.cfg, h.proname).toMatch(/search_path=""/);
  });

  it('rejects non-admin, anonymous and uid-less callers with 42501 before reading anything', async () => {
    for (const actor of [{ uid: STUDENT_PROFILE, admin: false }, { uid: null, admin: false }, { uid: null, admin: true }]) {
      await asActor(db, actor);
      const error = await db.query(`select public.admin_home_snapshot_v1() as v`).then(() => null, (e) => e);
      expect(error?.message, JSON.stringify(actor)).toBe('admin required');
      expect(error.code).toBe('42501');
    }
    await asActor(db, { uid: ADMIN, admin: true });
    expect((await one(`select public.admin_home_snapshot_v1() as v`)).v.version).toBe('admin_home_snapshot.v1');
  });

  it('returns the exact versioned zero-state shape on an empty academy', async () => {
    const snap = await snapshotAt('2026-12-08T08:00:00Z');
    expect(snap).toEqual({
      version: 'admin_home_snapshot.v1',
      generated_at: '2026-12-08T08:00:00.000000Z',
      as_of_day: '2026-12-08',
      metrics: METRIC_KEYS.map((key) => ({ key, count: 0, excluded_test: 0, unlinked: ACCOUNT_LINKED.has(key) ? 0 : null })),
      needs_action_students: [],
    });
  });

  it('derives as_of_day in Asia/Seoul, not UTC, and stamps generated_at in canonical UTC', async () => {
    expect(await snapshotAt('2026-12-08T14:59:59.999999Z')).toMatchObject({ as_of_day: '2026-12-08', generated_at: '2026-12-08T14:59:59.999999Z' });
    expect(await snapshotAt('2026-12-08T15:00:00Z')).toMatchObject({ as_of_day: '2026-12-09', generated_at: '2026-12-08T15:00:00.000000Z' });
    await db.exec(`set timezone = 'America/Los_Angeles'`);
    try {
      expect(await snapshotAt('2026-12-08T15:00:00Z')).toMatchObject({ as_of_day: '2026-12-09', generated_at: '2026-12-08T15:00:00.000000Z' });
    } finally {
      await db.exec(`reset timezone`);
    }
  });

  it('enforces the authenticated-only grant at the role level (anon cannot even call it)', async () => {
    await asActor(db);
    await db.exec(`set role anon`);
    try {
      const error = await db.query(`select public.admin_home_snapshot_v1()`).then(() => null, (e) => e);
      expect(error?.code).toBe('42501');
      expect(error.message).toMatch(/permission denied for function admin_home_snapshot_v1/);
    } finally {
      await db.exec(`reset role`);
    }
    await db.exec(`set role authenticated`);
    try {
      expect((await one(`select public.admin_home_snapshot_v1() as v`)).v.version).toBe('admin_home_snapshot.v1');
    } finally {
      await db.exec(`reset role`);
    }
  });
});

describe('admin_home_snapshot_v1 — registry student status facts', () => {
  useFreshDb();

  it('counts each canonical status by student UUID, never by name, and reports excluded test rows', async () => {
    await student('김학생');
    await student('김학생'); // same display name, different student: both count
    await student('가상 재원', { test: true });
    await student('휴원생', { status: 'paused' });
    await student('복학생', { status: 'returning' });
    await student('퇴원생', { status: 'withdrawn' });
    await student('가상 퇴원', { status: 'withdrawn', test: true });
    const m = metricsOf(await snapshotAt('2026-12-08T08:00:00Z'));
    expect(m.students_active).toEqual([2, 1, null]);
    expect(m.students_paused).toEqual([1, 0, null]);
    expect(m.students_returning).toEqual([1, 0, null]);
    expect(m.students_withdrawn).toEqual([1, 1, null]);
  });
});

describe('admin_home_snapshot_v1 — attendance today (KST) and older unresolved work', () => {
  useFreshDb();
  const NOW = '2026-12-08T08:00:00Z'; // KST 2026-12-08 17:00
  const DAY = '2026-12-08';
  let testStudents;

  beforeAll(async () => {
    const s = {};
    for (const key of ['A', 'B', 'C', 'D', 'E', 'F', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'P', 'Q', 'R', 'S']) s[key] = await student(`학생${key}`);
    s.T = await student('가상 오늘', { test: true });
    s.TT = await student('가상 지난', { test: true });
    testStudents = new Set([s.T, s.TT]);

    // Today, KST 15:00–16:00: time-based missing, time-based checkout, completed visit, planned late, absent, test row.
    const s1 = await session('2026-12-08T06:00:00Z', '2026-12-08T07:00:00Z');
    await attend(s.A, s1);
    await attend(s.B, s1, { status: 'present', checkedIn: '2026-12-08T05:55:00Z' });
    await attend(s.C, s1, { status: 'present', checkedIn: '2026-12-08T05:55:00Z', checkedOut: '2026-12-08T07:05:00Z' });
    await lateException(await attend(s.D, s1));
    await attend(s.L, s1, { status: 'absent' });
    await attend(s.T, s1);
    // Today, KST 16:50–18:00: not yet missing, follow-up-driven missing and checkout.
    const s2 = await session('2026-12-08T07:50:00Z', '2026-12-08T09:00:00Z');
    await attend(s.E, s2);
    await followup(await attend(s.F, s2), 'missing');
    await followup(await attend(s.H, s2, { status: 'present', checkedIn: '2026-12-08T07:45:00Z' }), 'checkout_needed');
    // Today but cancelled: never counted.
    await attend(s.I, await session('2026-12-08T03:00:00Z', '2026-12-08T04:00:00Z', { status: 'cancelled' }));
    // KST 2026-12-08 00:30 is still today in Seoul although the UTC date is 12-07.
    await attend(s.J, await session('2026-12-07T15:30:00Z', '2026-12-07T16:30:00Z', { individual: s.J }));
    // KST 2026-12-09 00:30 is tomorrow although the UTC date is 12-08.
    await attend(s.K, await session('2026-12-08T15:30:00Z', '2026-12-08T16:30:00Z', { individual: s.K }));

    // Older: stale scheduled, a present visit with nothing open, open checkout follow-up,
    // cancelled, planned exception, and a very old stale row (no rolling cutoff).
    const o1 = await session('2026-12-01T06:00:00Z', '2026-12-01T07:00:00Z');
    await attend(s.M, o1);
    await attend(s.N, o1, { status: 'present', checkedIn: '2026-12-01T05:55:00Z' });
    await followup(await attend(s.P, o1, { status: 'present', checkedIn: '2026-12-01T05:55:00Z' }), 'checkout_needed');
    await lateException(await attend(s.R, o1));
    await attend(s.TT, o1);
    await attend(s.Q, await session('2026-12-02T06:00:00Z', '2026-12-02T07:00:00Z', { status: 'cancelled' }));
    await attend(s.S, await session('2025-01-06T06:00:00Z', '2025-01-06T07:00:00Z'));
  }, 60_000);

  it('counts today\'s non-cancelled sessions and the missing/checkout split with test rows excluded', async () => {
    const m = metricsOf(await snapshotAt(NOW));
    expect(m.sessions_today).toEqual([9, 1, null]);
    expect(m.attendance_missing_today).toEqual([3, 1, null]);
    expect(m.checkout_needed_today).toEqual([2, 0, null]);
    expect(m.attendance_missing_older).toEqual([2, 1, null]);
    expect(m.checkout_needed_older).toEqual([1, 0, null]);
    expect(m.attendance_missing).toEqual([5, 2, null]);
    expect(m.checkout_needed).toEqual([3, 0, null]);
    // The real payload satisfies the frontend's strict contract at several instants.
    for (const at of [NOW, '2026-12-08T15:00:00Z', '2026-12-09T03:00:00Z', '2030-06-01T03:00:00Z']) {
      const parsed = parseAdminHomeSnapshot(await snapshotAt(at));
      expect(parsed.generatedAt, at).toBe(new Date(at).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z'));
    }
  });

  it('agrees with the existing today-operations definitions once test rows are removed', async () => {
    const ops = (await one(`select private.admin_operations_snapshot_for($1::date) as s`, [DAY])).s;
    // Classify each subset with the plain bucket rules (the flag would route test rows to test_data).
    const plain = ({ is_test_data: _flag, ...row }) => row;
    const real = ops.sessions.filter((row) => !testStudents.has(row.student_id)).map(plain);
    const test = ops.sessions.filter((row) => testStudents.has(row.student_id)).map(plain);
    const today = buildOperationsBuckets({ sessions: real }, NOW).counts;
    const todayTest = buildOperationsBuckets({ sessions: test }, NOW).counts;
    const m = metricsOf(await snapshotAt(NOW));
    expect(m.sessions_today).toEqual([real.filter((r) => r.session_status !== 'cancelled').length, test.filter((r) => r.session_status !== 'cancelled').length, null]);
    expect(m.attendance_missing_today).toEqual([today.missing, todayTest.missing, null]);
    expect(m.checkout_needed_today).toEqual([today.checkout_needed, todayTest.checkout_needed, null]);
    // Older work: the server's full-queue aggregate counts real + test rows together.
    const queue = (await one(`select private.operations_queue_counts($1::date) as c`, [DAY])).c.unresolved_sessions;
    expect(m.attendance_missing_older[0] + m.attendance_missing_older[1]).toBe(queue.missing);
    expect(m.checkout_needed_older[0] + m.checkout_needed_older[1]).toBe(queue.checkout_needed);
  });

  // The today-attendance destination (admin_today_operations → buildOperationsBuckets) must show
  // the population Home counts: the same is_test_data split, carried on every row and aggregate.
  const SESSION_ROW_KEYS = ['attendance_id', 'class_session_id', 'student_id', 'student_name', 'grade', 'class_name', 'starts_at', 'ends_at',
    'session_status', 'missing_after_minutes', 'status', 'checked_in_at', 'checked_out_at', 'check_in_source', 'checkout_source',
    'exception', 'open_followups', 'plan_status', 'messages', 'account_linked', 'learning_device', 'is_test_data'];
  const UNRESOLVED_BUCKETS = ['total', 'missing', 'planned_exceptions', 'present', 'late', 'absent', 'checkout_needed', 'plan_missing'];

  it('adds exactly is_test_data to every today-operations row and an excluded_test split to the older aggregate', async () => {
    const ops = (await one(`select private.admin_operations_snapshot_for($1::date) as s`, [DAY])).s;
    for (const row of [...ops.sessions, ...ops.unresolved_sessions]) {
      expect(Object.keys(row).sort(), row.attendance_id).toEqual([...SESSION_ROW_KEYS].sort());
      expect(row.is_test_data, row.attendance_id).toBe(testStudents.has(row.student_id));
    }
    const meta = ops.queues.unresolved_sessions;
    expect(Object.keys(meta).sort()).toEqual([...UNRESOLVED_BUCKETS, 'excluded_test', 'has_more', 'next_cursor'].sort());
    expect(Object.keys(meta.excluded_test).sort()).toEqual([...UNRESOLVED_BUCKETS].sort());
    // Existing aggregate keys keep counting every row; excluded_test is the test subset.
    expect(meta.missing).toBe(3);
    expect(meta.excluded_test).toEqual({ total: 1, missing: 1, planned_exceptions: 0, present: 0, late: 0, absent: 0, checkout_needed: 0, plan_missing: 0 });
    // The paged endpoint serves the same row shape.
    await asActor(db);
    const page = (await one(`select private.operations_queue_page('unresolved_sessions', $1::date, null, 1) as p`, [DAY])).p;
    expect(Object.keys(page.items[0]).sort()).toEqual([...SESSION_ROW_KEYS].sort());
  });

  it('lands the today-attendance destination on exactly the Home missing/checkout counts, test rows in their own bucket', async () => {
    const ops = (await one(`select private.admin_operations_snapshot_for($1::date) as s`, [DAY])).s;
    const buckets = buildOperationsBuckets(ops, NOW);
    const m = metricsOf(await snapshotAt(NOW));
    expect(buckets.population).toBe('partitioned');
    expect(buckets.counts.missing).toBe(m.attendance_missing[0]);
    expect(buckets.counts.checkout_needed).toBe(m.checkout_needed[0]);
    expect(buckets.lists.missing.length).toBe(m.attendance_missing[0]); // one page holds every older row here
    expect(buckets.lists.missing.some((row) => testStudents.has(row.student_id))).toBe(false);
    expect(buckets.lists.test_data.map((row) => row.student_id).every((id) => testStudents.has(id))).toBe(true);
    expect(buckets.counts.test_data).toBe(2);
  });

  it('keeps unresolved older work visible no matter how old it is and moves today\'s rows to older tomorrow', async () => {
    // Years later every still-scheduled, non-cancelled, exception-free row remains missing:
    // A, E, F, J, K, M, S (+ test T, TT). Nothing ages out.
    const later = metricsOf(await snapshotAt('2030-06-01T03:00:00Z'));
    expect(later.sessions_today).toEqual([0, 0, null]);
    expect(later.attendance_missing_older).toEqual([7, 2, null]);
    const tomorrow = metricsOf(await snapshotAt('2026-12-09T03:00:00Z')); // KST 12-09 12:00
    expect(tomorrow.sessions_today).toEqual([1, 0, null]); // K's KST-midnight session
    // A, E, F, J (today's stale scheduled) join M and S; D and R keep their planned exception.
    expect(tomorrow.attendance_missing_older).toEqual([6, 2, null]);
  });
});

describe('admin_home_snapshot_v1 — account-linked learning work', () => {
  useFreshDb();
  const NOW = '2026-12-08T08:00:00Z';
  const ids = {};

  beforeAll(async () => {
    // Two different students share one display name, each with its own login profile.
    ids.pA = await profile('김학생');
    ids.pB = await profile('김학생');
    ids.pU = await profile('계정만 있음'); // login account never linked to the registry
    ids.pT = await profile('가상 계정');
    ids.pS = await profile('정지 계정', { suspended: true });
    ids.pC = await profile('완료 학생');
    ids.SA = await student('김학생', { account: ids.pA });
    ids.SB = await student('김학생', { account: ids.pB });
    await student('가상 학생', { test: true, account: ids.pT });
    await student('정지 학생', { account: ids.pS });
    await student('완료 학생', { account: ids.pC });
    await student('계정 없는 학생'); // registry-only student: no account-linked work

    // pA covers every adminWorkflowMeta branch.
    await assignment(ids.pA, { due: '2026-12-05T00:00:00Z' }); // ≥ 2 days late, never submitted → principal_check
    await assignment(ids.pA, { due: '2026-12-06T08:00:00Z' }); // exactly 2 days → principal_check
    await assignment(ids.pA, { due: '2026-12-07T09:00:00Z' }); // < 2 days late → overdue
    await assignment(ids.pA, { due: NOW }); // due exactly now → still open
    await assignment(ids.pA, { due: '2026-12-20T00:00:00Z' }); // open
    await assignment(ids.pA); // no due date → open
    await assignment(ids.pA, { attempts: ['submitted'] }); // submitted
    await assignment(ids.pA, { due: '2026-11-01T00:00:00Z', attempts: ['needs_revision', 'submitted'] }); // latest wins → submitted
    await assignment(ids.pA, { attempts: ['needs_revision'] }); // needs_revision
    await assignment(ids.pA, { attempts: ['needs_revision', 'needs_revision'] }); // 2nd revision → principal_check
    await assignment(ids.pA, { due: '2026-11-01T00:00:00Z', attempts: ['completed'] }); // completed
    await assignment(ids.pB, { attempts: ['submitted'] });
    await question(ids.pB);
    await assignment(ids.pU, { due: '2026-12-08T00:00:00Z' }); // overdue, unlinked account
    await question(ids.pU);
    await assignment(ids.pT, { attempts: ['submitted'] }); // test student: excluded
    await question(ids.pT);
    await assignment(ids.pS, { attempts: ['submitted'] }); // suspended: outside the active population
    await question(ids.pS); // open questions are counted for every account (existing inbox population)
    await assignment(ids.pC, { attempts: ['completed'] });
    await question(ids.pC, 'answered');
    await question(ids.pA, 'closed');
  }, 60_000);

  it('classifies assignments exactly like adminWorkflowMeta over active accounts and splits test/unlinked coverage', async () => {
    const m = metricsOf(await snapshotAt(NOW));
    expect(m.assignments_principal_check).toEqual([3, 0, 0]);
    expect(m.assignments_submitted).toEqual([3, 1, 0]);
    expect(m.assignments_needs_revision).toEqual([1, 0, 0]);
    expect(m.assignments_overdue).toEqual([2, 0, 1]);
    expect(m.questions_open).toEqual([3, 1, 1]);
  });

  it('counts students needing action by profile UUID (duplicate names stay distinct) and lists the identities', async () => {
    const snap = await snapshotAt(NOW);
    expect(metricsOf(snap).students_needing_action).toEqual([3, 1, 1]);
    const expected = [
      { profile_id: ids.pA, student_id: ids.SA },
      { profile_id: ids.pB, student_id: ids.SB },
      { profile_id: ids.pU, student_id: null },
    ].sort((a, b) => (a.profile_id < b.profile_id ? -1 : 1));
    expect(snap.needs_action_students).toEqual(expected);
    expect(parseAdminHomeSnapshot(snap).needsActionStudents.map((s) => s.studentId)).toEqual(expected.map((s) => s.student_id));
  });

  it('agrees with summarizeAdminWorkflows over the same rows once test-linked accounts are removed', async () => {
    const rows = await all(`select a.id, a.title, a.due_at,
        jsonb_build_object('name', p.name, 'suspended_at', p.suspended_at) as profiles,
        coalesce((select jsonb_agg(jsonb_build_object('attempt_no', s.attempt_no, 'status', s.status)) from public.submissions s where s.assignment_id = a.id), '[]'::jsonb) as submissions,
        coalesce(st.is_test_data, false) as test
      from public.assignments a join public.profiles p on p.id = a.student_id left join public.students st on st.account_profile_id = a.student_id`);
    const real = rows.filter((row) => !row.test).map(({ test, ...row }) => ({ ...row, due_at: row.due_at && new Date(row.due_at).toISOString() }));
    const { counts } = summarizeAdminWorkflows(real.filter(isActiveStudentAssignment), new Date(NOW));
    const m = metricsOf(await snapshotAt(NOW));
    expect({
      principal_check: m.assignments_principal_check[0], submitted: m.assignments_submitted[0],
      needs_revision: m.assignments_needs_revision[0], overdue: m.assignments_overdue[0],
    }).toEqual(counts);
  });

  it('moves a never-submitted assignment from overdue to principal_check at exactly 2 days', async () => {
    const before = metricsOf(await snapshotAt('2026-12-09T08:59:59Z'));
    const after = metricsOf(await snapshotAt('2026-12-09T09:00:00Z'));
    // pA's 12-07T09:00 assignment crosses the 2-day line; pA's 12-08T08:00 and pU's 12-08T00:00
    // ones are overdue by then and stay overdue.
    expect([before.assignments_principal_check[0], before.assignments_overdue[0]]).toEqual([3, 3]);
    expect([after.assignments_principal_check[0], after.assignments_overdue[0]]).toEqual([4, 2]);
  });
});

describe('admin_home_snapshot_v1 — no PII and exact payload grammar', () => {
  useFreshDb();
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it('returns only versioned counts and opaque UUID identities even when every free-text column holds a canary', async () => {
    const account = await profile(`카나리아이름 ${SECRET}`);
    const s = await student(`카나리아학생 ${SECRET}`, { account });
    await student(`가상 ${SECRET}`, { test: true });
    // The public RPC reads the real clock: seed the session at 00:01 of the real KST day.
    const kstMorning = (await one(`select (((now() at time zone 'Asia/Seoul')::date + time '00:01') at time zone 'Asia/Seoul') as s`)).s;
    const today = await session(kstMorning, new Date(kstMorning.getTime() + 3_600_000));
    await followup(await attend(s, today), 'missing');
    await assignment(account, { attempts: ['submitted'] });
    await question(account);
    await raw(`insert into public.parent_messages (student_id, message_type, template_code, template_version, rendered_body, recipient_label, recipient_phone_last4, status, idempotency_key, dry_run, failed_at, failure_code)
      values ($1, 'absent', 'attendance_absent', 1, $2, $3, '8765', 'failed', $4, true, now(), $5)`, [s, `본문 ${SECRET}`, `어머니 ${SECRET}`, `k-${SECRET}`, `provider ${SECRET}`]);

    // Through the real public RPC as an admin, not only the private implementation.
    await asActor(db);
    const snap = (await one(`select public.admin_home_snapshot_v1() as v`)).v;
    const text = JSON.stringify(snap);
    for (const canary of [SECRET, PHONE, '8765', '카나리아', '어머니', '보호자', '메모', '질문', '풀이', '과제']) expect(text, canary).not.toContain(canary);
    expect(text).not.toMatch(/name|phone|note|body|title|recipient|reason|code|token|hash|verifier/i);

    expect(new Set(Object.keys(snap))).toEqual(new Set(['version', 'generated_at', 'as_of_day', 'metrics', 'needs_action_students']));
    expect(snap.metrics.map((m) => m.key)).toEqual(METRIC_KEYS);
    for (const m of snap.metrics) {
      expect(new Set(Object.keys(m)), m.key).toEqual(new Set(['key', 'count', 'excluded_test', 'unlinked']));
      for (const field of ['count', 'excluded_test']) expect(Number.isInteger(m[field]) && m[field] >= 0, `${m.key}.${field}`).toBe(true);
      if (ACCOUNT_LINKED.has(m.key)) expect(Number.isInteger(m.unlinked) && m.unlinked >= 0 && m.unlinked <= m.count, m.key).toBe(true);
      else expect(m.unlinked, m.key).toBeNull();
    }
    expect(snap.needs_action_students).toEqual([{ profile_id: account, student_id: s }]);
    for (const entry of snap.needs_action_students) {
      expect(new Set(Object.keys(entry))).toEqual(new Set(['profile_id', 'student_id']));
      expect(entry.profile_id).toMatch(UUID);
      expect(entry.student_id).toMatch(UUID);
    }
    expect(metricsOf(snap).attendance_missing_today).toEqual([1, 0, null]);
    expect(parseAdminHomeSnapshot(snap).metrics.attendance_missing_today.count).toBe(1);
  });
});

describe('admin_home_snapshot_v1 — planned exceptions with tied created_at are deterministic', () => {
  useFreshDb();
  const NOW = '2026-12-08T08:00:00Z';
  const DAY = '2026-12-08';
  const TIE = '2026-12-08T05:00:00Z';
  const exception = (attendanceId, status) => raw(`insert into public.attendance_exceptions (attendance_id, student_id, class_session_id, exception_type, status, created_at, updated_at, created_by, updated_by)
    select r.id, r.student_id, r.class_session_id, 'planned_absence', $2, $3, $3, $4, $4 from public.attendance_records r where r.id = $1`, [attendanceId, status, TIE, ADMIN]);
  const rows = {};

  beforeAll(async () => {
    const s1 = await session('2026-12-08T06:00:00Z', '2026-12-08T07:00:00Z'); // long past missing_after
    // Both physical orders of an expired and an active exception sharing one created_at.
    rows.expiredFirst = await attend(await student('동시각 A'), s1);
    await exception(rows.expiredFirst, 'expired');
    await exception(rows.expiredFirst, 'active');
    rows.activeFirst = await attend(await student('동시각 B'), s1);
    await exception(rows.activeFirst, 'active');
    await exception(rows.activeFirst, 'expired');
    // Unchanged rule: without an active exception the row is missing, whatever else was recorded.
    rows.onlyFinal = await attend(await student('만료만'), s1);
    await exception(rows.onlyFinal, 'expired');
    await exception(rows.onlyFinal, 'cancelled');
  }, 60_000);

  it('treats a scheduled row with an active exception as planned, never missing, regardless of row order', async () => {
    expect(metricsOf(await snapshotAt(NOW)).attendance_missing_today).toEqual([1, 0, null]);
  });

  it('shows the same active exception in today\'s operations rows, so the destination buckets agree', async () => {
    const ops = (await one(`select public.admin_today_operations_v1($1::timestamptz) as s`, [NOW])).s;
    const byId = Object.fromEntries(ops.sessions.map((row) => [row.attendance_id, row]));
    expect(byId[rows.expiredFirst].exception.status).toBe('active');
    expect(byId[rows.activeFirst].exception.status).toBe('active');
    expect(byId[rows.onlyFinal].exception.status).toBe('expired');
    const buckets = buildOperationsBuckets(ops, NOW);
    expect(buckets.counts.missing).toBe(1);
    expect(buckets.counts.planned_exceptions).toBe(2);
  });
});
