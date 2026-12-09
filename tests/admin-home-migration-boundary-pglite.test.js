// Migration boundary for 20261214000000_admin_home_snapshot_v1: it CREATE OR REPLACEs two existing
// private helpers (operations_session_json, operations_queue_counts). Representative rows are
// seeded on the chain *before* this migration, every payload is captured, then only this migration
// is applied and the same payloads are captured again. Every pre-existing field and count must be
// byte-identical (jsonb text) except the explicitly additive is_test_data / excluded_test and the
// deterministic outcome of an exact created_at exception tie (active first, then id).
// Native PostgreSQL EXPLAIN at production volume is not claimed here; it stays a staging gate.
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, createOpsDb, OPS_MIGRATIONS } from './helpers/ops-db.js';

const MIGRATION = '20261214000000_admin_home_snapshot_v1.sql';
const BEFORE = OPS_MIGRATIONS.filter((file) => file !== MIGRATION);
let db;
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
const raw = async (sql, params = []) => {
  await db.exec(`set session_replication_role = replica`);
  try { return (await db.query(sql, params)).rows; } finally { await db.exec(`set session_replication_role = origin`); }
};
let seq = 0;
const student = async (name, test = false) => (await raw(`insert into public.students (name, status, is_test_data, created_by, updated_by)
  values ($1, 'active', $2, $3, $3) returning id`, [name, test, ADMIN]))[0].id;
const individualSession = async (studentId, startsAt, endsAt) => (await raw(`insert into public.class_sessions
    (individual_student_id, starts_at, ends_at, status, late_after_minutes, missing_after_minutes, created_by, updated_by)
  values ($1, $2, $3, 'scheduled', 10, 15, $4, $4) returning id`, [studentId, startsAt, endsAt, ADMIN]))[0].id;
async function session(startsAt, endsAt, status = 'scheduled') {
  const course = (await raw(`insert into public.courses (name, created_by, updated_by) values ($1, $2, $2) returning id`, [`과정-${seq += 1}`, ADMIN]))[0].id;
  const group = (await raw(`insert into public.class_groups (course_id, name, created_by, updated_by) values ($1, 'A반', $2, $2) returning id`, [course, ADMIN]))[0].id;
  return (await raw(`insert into public.class_sessions (class_group_id, starts_at, ends_at, status, late_after_minutes, missing_after_minutes, created_by, updated_by)
    values ($1, $2, $3, $4, 10, 15, $5, $5) returning id`, [group, startsAt, endsAt, status, ADMIN]))[0].id;
}
const attend = async (studentId, sessionId, { status = 'scheduled', checkedIn = false, checkedOut = false } = {}) => (await raw(`insert into public.attendance_records
    (student_id, class_session_id, scheduled_at, status, checked_in_at, checked_out_at, check_in_source, checkout_source, created_by, updated_by)
  select $1, s.id, s.starts_at, $3, case when $4 then s.starts_at end, case when $5 then s.ends_at end,
    case when $4 then 'kiosk' end, case when $5 then 'kiosk' end, $6, $6
  from public.class_sessions s where s.id = $2 returning id`, [studentId, sessionId, status, checkedIn, checkedOut, ADMIN]))[0].id;
const followup = (attendanceId, kind) => raw(`insert into public.attendance_followups (attendance_id, kind) values ($1, $2)`, [attendanceId, kind]);
const exception = (attendanceId, status, createdAt) => raw(`insert into public.attendance_exceptions
    (attendance_id, student_id, class_session_id, exception_type, status, created_at, updated_at, created_by, updated_by)
  select r.id, r.student_id, r.class_session_id, 'planned_absence', $2, $3, $3, $4, $4 from public.attendance_records r where r.id = $1`, [attendanceId, status, createdAt, ADMIN]);
const plan = (studentId, day, status) => raw(`insert into public.daily_learning_plans (student_id, plan_date, source_revision, status, published_at, created_by)
  values ($1, $2, 1, $3, case when $3 = 'draft' then null else now() end, $4)`, [studentId, day, status, ADMIN]);
const message = (attendanceId, type, status) => raw(`insert into public.parent_messages
    (student_id, attendance_id, message_type, template_code, template_version, rendered_body, status, idempotency_key, failed_at, failure_code)
  select r.student_id, r.id, $2, 'tpl', 1, '본문', $3, $4, case when $3 = 'failed' then now() end, case when $3 = 'failed' then 'E1' end
  from public.attendance_records r where r.id = $1`, [attendanceId, type, status, `key-${seq += 1}`]);
const batch = (attendanceId, status) => raw(`insert into public.makeup_offer_batches (attendance_id, student_id, origin, status)
  select r.id, r.student_id, 'absence', $2 from public.attendance_records r where r.id = $1`, [attendanceId, status]);

// Days the counts are taken for: before, between and after the seeded sessions, and today.
const DAYS = ['2026-11-20', '2026-11-22', '2026-11-23', '2026-11-25', '2026-12-31'];
const sessionsText = () => all(`select r.id, private.operations_session_json(r.id)::text as v from public.attendance_records r order by r.id`);
const countsText = (day) => all(`select private.operations_queue_counts($1::date)::text as v`, [day]);
const ids = {};
let pre;
let post;

beforeAll(async () => {
  db = await createOpsDb(BEFORE, { supabaseDefaultPrivileges: true });
  expect((await all(`select pg_get_functiondef('private.operations_session_json(uuid)'::regprocedure) as d`))[0].d).not.toContain('is_test_data');

  const [r1, r2, r3, r4] = [await student('실1'), await student('실2'), await student('실3'), await student('실4')];
  const [t1, t2] = [await student('가상1', true), await student('가상2', true)];
  const s1 = await session('2026-11-21T01:00:00Z', '2026-11-21T02:00:00Z');
  const s2 = await session('2026-11-24T06:00:00Z', '2026-11-24T07:00:00Z');
  const s3 = await session('2026-11-24T09:00:00Z', '2026-11-24T10:00:00Z', 'cancelled');
  ids.missing = await attend(r1, s1);
  ids.planned = await attend(r2, s1);
  await exception(ids.planned, 'active', '2026-11-20T00:00:00Z');
  ids.checkoutByTime = await attend(r3, s1, { status: 'present', checkedIn: true });
  ids.lateFollowup = await attend(r4, s1, { status: 'late', checkedIn: true });
  await followup(ids.lateFollowup, 'checkout_needed');
  await plan(r4, '2026-11-21', 'published');
  ids.testMissing = await attend(t1, s1);
  ids.testPresent = await attend(t2, s1, { status: 'present', checkedIn: true });
  await message(ids.missing, 'missing', 'failed');
  ids.absent = await attend(r1, s2, { status: 'absent' });
  await message(ids.absent, 'absent', 'draft');
  await batch(ids.absent, 'draft');
  ids.excused = await attend(r2, s2, { status: 'excused' });
  await batch(ids.excused, 'manual_followup');
  ids.testDone = await attend(t1, s2, { status: 'present', checkedIn: true, checkedOut: true });
  await plan(t1, '2026-11-24', 'draft');
  ids.cancelled = await attend(r3, s3);
  // An individual (no class group) session: class_name falls back to 개별수업.
  ids.individual = await attend(r2, await individualSession(r2, '2026-11-24T11:00:00Z', '2026-11-24T12:00:00Z'));
  // Exact created_at ties between an expired and an active exception, in both physical orders.
  ids.tieExpiredFirst = await attend(r4, s2);
  await exception(ids.tieExpiredFirst, 'expired', '2026-11-23T00:00:00Z');
  await exception(ids.tieExpiredFirst, 'active', '2026-11-23T00:00:00Z');
  ids.tieActiveFirst = await attend(t2, s2);
  await exception(ids.tieActiveFirst, 'active', '2026-11-23T00:00:00Z');
  await exception(ids.tieActiveFirst, 'expired', '2026-11-23T00:00:00Z');

  pre = { sessions: await sessionsText(), counts: await Promise.all(DAYS.map(countsText)) };
  await db.exec(await readFile(new URL(`../supabase/migrations/${MIGRATION}`, import.meta.url), 'utf8'));
  post = {
    sessions: await all(`select r.id, (private.operations_session_json(r.id) - 'is_test_data')::text as v,
        (private.operations_session_json(r.id) -> 'is_test_data') as flag, st.is_test_data as truth,
        private.operations_session_json(r.id)::text as full
      from public.attendance_records r join public.students st on st.id = r.student_id order by r.id`),
    counts: await Promise.all(DAYS.map((day) => all(`select (private.operations_queue_counts($1::date) #- '{unresolved_sessions,excluded_test}')::text as v,
        private.operations_queue_counts($1::date) -> 'unresolved_sessions' as u`, [day]))),
  };
}, 180_000);
afterAll(async () => { if (db) await db.close(); db = null; });

const TIES = () => [ids.tieExpiredFirst, ids.tieActiveFirst];

describe('operations_session_json across the migration boundary', () => {
  it('captured every seeded row before and after', () => {
    expect(pre.sessions).toHaveLength(13);
    expect(post.sessions.map((row) => row.id)).toEqual(pre.sessions.map((row) => row.id));
  });

  it('is byte-identical for every row outside an exact exception tie, apart from the additive is_test_data', () => {
    const before = Object.fromEntries(pre.sessions.map((row) => [row.id, row.v]));
    for (const row of post.sessions.filter((entry) => !TIES().includes(entry.id))) {
      expect(row.v, row.id).toBe(before[row.id]);
    }
  });

  it('adds is_test_data as the student registry flag on every row', () => {
    for (const row of post.sessions) expect(row.flag, row.id).toBe(row.truth);
    expect(post.sessions.filter((row) => row.flag).length).toBe(4);
  });

  it('on an exact created_at tie keeps every other field and now always shows the active exception', () => {
    const before = Object.fromEntries(pre.sessions.map((row) => [row.id, JSON.parse(row.v)]));
    for (const row of post.sessions.filter((entry) => TIES().includes(entry.id))) {
      const after = JSON.parse(row.v);
      const { exception: newException, ...rest } = after;
      const { exception: oldException, ...oldRest } = before[row.id];
      expect(rest).toEqual(oldRest);
      expect(newException.status).toBe('active');
      // The tie candidates are the same two exceptions; only the choice between them is now fixed.
      expect(['active', 'expired']).toContain(oldException.status);
      expect(newException.type).toBe(oldException.type);
    }
  });
});

describe('operations_queue_counts across the migration boundary', () => {
  it('is byte-identical for every pre-existing key on every day, apart from the additive excluded_test', () => {
    DAYS.forEach((day, index) => {
      expect(post.counts[index][0].v, day).toBe(pre.counts[index][0].v);
    });
  });

  it('excluded_test has exactly the pre-existing unresolved keys, each the is_test_data subset of its count', () => {
    DAYS.forEach((day, index) => {
      const { excluded_test: excluded, ...allRows } = post.counts[index][0].u;
      expect(Object.keys(excluded).sort(), day).toEqual(Object.keys(allRows).sort());
      for (const key of Object.keys(allRows)) expect(excluded[key], `${day} ${key}`).toBeLessThanOrEqual(allRows[key]);
    });
    // On 2026-12-31 every seeded session is older. Unresolved test rows (is_older_unresolved): 가상1
    // scheduled (missing), 가상1 checked out with only a draft plan (present, plan_missing) and 가상2's
    // tied row (planned: it has an active exception). 가상2's present row has no open follow-up, draft
    // plan or draft message, so it is resolved. Real: 실1 missing, 실2 planned, 실4 follow-up, 실1 absent
    // with a draft message, 실4 tied scheduled row, 실2 individual scheduled row.
    const lastDay = post.counts[DAYS.indexOf('2026-12-31')][0].u;
    expect(lastDay.excluded_test).toEqual({
      total: 3, missing: 1, planned_exceptions: 1, present: 1, late: 0, absent: 0, checkout_needed: 0, plan_missing: 1,
    });
    expect(lastDay.total).toBe(9);
  });
});
