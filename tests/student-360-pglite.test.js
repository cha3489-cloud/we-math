import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsDb, asActor, OPS_MIGRATIONS, ADMIN, STUDENT_PROFILE, OTHER_PROFILE } from './helpers/ops-db.js';

// Phase 2 학생 360도 통합 상세: one admin-only summary RPC plus one keyset-paged history RPC per
// section. Rows are seeded straight into the real tables (triggers off) so every section can be
// populated for two students at once and checked for cross-student isolation and leakage.
const MIGRATION = '20261206000000_student_360_detail.sql';
const SECTIONS = ['attendance', 'sessions', 'plans', 'assignments', 'questions', 'admissions', 'messages'];
const SECRET = '비밀';

let db;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const raw = async (sql, params = []) => {
  await db.exec(`set session_replication_role = replica`);
  try { return (await db.query(sql, params)).rows; } finally { await db.exec(`set session_replication_role = origin`); }
};
const summary = async (id) => (await one(`select public.admin_student_360($1) as v`, [id])).v;
const page = async (id, section, cursor = null, limit = null) => (await one(
  `select public.admin_student_360_history($1, $2, $3::timestamptz, $4::uuid, $5) as v`,
  [id, section, cursor?.before_at ?? null, cursor?.before_id ?? null, limit],
)).v;
async function drain(id, section, limit = 20) {
  const pages = [];
  let cursor = null;
  for (let i = 0; i < 20; i += 1) {
    const p = await page(id, section, cursor, limit);
    pages.push(p);
    if (!p.has_more) break;
    cursor = p.next_cursor;
  }
  return pages;
}

let seq = 0;
async function createStudent(name, { profile = null, phone = '010-1111-2222' } = {}) {
  const id = (await one(`select public.admin_create_student($1, '중2', '테스트중', 'active', false, '어머니', $2, '2026-03-02', $3) as id`,
    [name, phone, `내부 운영 메모 ${SECRET}`])).id;
  if (profile) await raw(`update public.students set account_profile_id=$2 where id=$1`, [id, profile]);
  return id;
}

// Populate every history section for one student. Every free-text column holds SECRET.
async function seedHistory(student, profile, base) {
  const ids = Object.fromEntries(SECTIONS.map((s) => [s, []]));
  const at = (h) => new Date(Date.UTC(2026, 10, 1, 7) + (base + h) * 3_600_000).toISOString();
  const att = (await raw(`insert into public.attendance_records (student_id, scheduled_at, status, absence_reason, note, created_by, updated_by)
    values ($1, $2, 'absent', $3, $3, $4, $4) returning id`, [student, at(1), `병원 ${SECRET}`, ADMIN]))[0].id;
  ids.attendance.push(att);
  await raw(`insert into public.makeup_plans (attendance_id, status, scheduled_at, method, note, created_by, updated_by)
    values ($1, 'planned', $2, 'in_person', $3, $4, $4)`, [att, at(30), `보강 메모 ${SECRET}`, ADMIN]);
  const plan = (await raw(`insert into public.daily_learning_plans (student_id, plan_date, source_revision, status, owner_note, created_by)
    values ($1, $2::date, 1, 'draft', $3, $4) returning id`, [student, at(2), `원장 메모 ${SECRET}`, ADMIN]))[0].id;
  ids.plans.push(plan);
  await raw(`insert into public.daily_learning_plan_items (plan_id, item_type, title, sort_order, internal_note) values ($1, 'redo', '재풀이 3번', 1, $2)`, [plan, `내부 ${SECRET}`]);
  const checkin = (await raw(`insert into public.session_checkins (request_id, student_id, lesson_date, homework_status, first_focus, caution, submitted_by, submitted_at)
    values (gen_random_uuid(), $1, $2::date, 'partial', 'concept', 'redo', $3, $2) returning id`, [student, at(3), profile || ADMIN]))[0].id;
  ids.sessions.push(checkin);
  await raw(`insert into public.session_checkouts (request_id, checkin_id, student_id, lesson_date, goal_status, redo_result, submitted_by)
    values (gen_random_uuid(), $1, $2, $3::date, 'partial', 'needs_help', $4)`, [checkin, student, at(3), profile || ADMIN]);
  await raw(`insert into public.session_interventions (request_id, checkin_id, student_id, lesson_date, actual_progress, blocked_type, blocked_note, redo_result, next_first_action, recorded_by)
    values (gen_random_uuid(), $1, $2, $3::date, '2단원 예제', 'concept', $4, 'needs_help', '개념 복습', $5)`, [checkin, student, at(3), `막힘 메모 ${SECRET}`, ADMIN]);
  const msg = (await raw(`insert into public.parent_messages (student_id, message_type, template_code, template_version, rendered_body, recipient_label, recipient_phone_last4, status, idempotency_key, dry_run, sent_at, created_at)
    values ($1, 'absent', 'attendance_absent', 1, $2, '어머니', '4321', 'sent', $3, true, $4, $4) returning id`, [student, `본문 ${SECRET}`, `k-${++seq}`, at(4)]))[0].id;
  ids.messages.push(msg);
  await raw(`insert into private.parent_message_recipients (message_id, phone) values ($1, '01055556666')`, [msg]);
  await raw(`insert into public.message_delivery_attempts (message_id, provider, attempt_no, status, lease_expires_at, completed_at) values ($1, 'dry_run', 1, 'delivered', $2, $2)`, [msg, at(4)]);
  const course = (await one(`insert into public.courses (name) values ($1) returning id`, [`과정-${base}`])).id;
  const group = (await one(`insert into public.class_groups (course_id, name) values ($1, 'A반') returning id`, [course])).id;
  await db.query(`insert into public.enrollments (student_id, course_id, class_group_id) values ($1, $2, $3)`, [student, course, group]);
  const adm = (await raw(`insert into public.admission_inquiries (source, source_key, source_fingerprint, state, student_name, grade, guardian_name, guardian_phone, intake, note,
      converted_student_id, converted_enrollment_id, converted_at, converted_by, created_by, created_at)
    select 'web_form', gen_random_uuid(), repeat('a', 64), 'enrolled', '상담학생', '중2', '어머니', '01077778888', $2::jsonb, $3,
      $1, (select id from public.enrollments where student_id=$1 limit 1), $4, $5, null, $4 returning id`,
  [student, JSON.stringify({ learningType: `대형학원 ${SECRET}` }), `상담 메모 ${SECRET}`, at(5), ADMIN]))[0].id;
  ids.admissions.push(adm);
  await raw(`insert into public.operations_audit (entity, entity_id, action, before_data, after_data, actor_id, actor_kind, occurred_at) values
    ('admission_inquiries', $1, 'INSERT', null, '{"state":"new"}', null, 'service', $2),
    ('admission_inquiries', $1, 'UPDATE', '{"state":"decision_pending"}', '{"state":"enrolled"}', $3, 'admin', $4)`, [adm, at(5), ADMIN, at(6)]);
  if (profile) {
    const assignment = (await raw(`insert into public.assignments (student_id, created_by, title, description, created_at) values ($1, $2, '쎈 3단원', $3, $4) returning id`,
      [profile, ADMIN, `과제 설명 ${SECRET}`, at(7)]))[0].id;
    ids.assignments.push(assignment);
    await raw(`insert into public.submissions (assignment_id, student_id, attempt_no, status, body, submitted_at) values ($1, $2, 1, 'needs_revision', $3, $4)`, [assignment, profile, `풀이 ${SECRET}`, at(8)]);
    const sub = (await raw(`select id from public.submissions where assignment_id=$1`, [assignment]))[0].id;
    const fb = (await raw(`insert into public.feedback (submission_id, author_id, body) values ($1, $2, $3) returning id`, [sub, ADMIN, `피드백 ${SECRET}`]))[0].id;
    await raw(`insert into public.feedback_items (feedback_id, problem_ref, review_tag, comment, redo_required) values ($1, '12', '계산·부호 확인', $2, true)`, [fb, `코멘트 ${SECRET}`]);
    const q = (await raw(`insert into public.questions (student_id, assignment_id, category, body, status, created_at) values ($1, $2, '기타', $3, 'open', $4) returning id`,
      [profile, assignment, `질문 ${SECRET}`, at(9)]))[0].id;
    ids.questions.push(q);
  }
  return ids;
}

let A; let B; let C; let idsA; let idsB;
beforeAll(async () => {
  db = await createOpsDb(OPS_MIGRATIONS.includes(MIGRATION) ? OPS_MIGRATIONS : [...OPS_MIGRATIONS, MIGRATION]);
  await asActor(db);
  A = await createStudent('가학생', { profile: STUDENT_PROFILE });
  B = await createStudent('나학생', { profile: OTHER_PROFILE, phone: '010-9999-0000' });
  C = await createStudent('다학생');
  idsA = await seedHistory(A, STUDENT_PROFILE, 0);
  idsB = await seedHistory(B, OTHER_PROFILE, 100);
  await seedHistory(C, null, 200);
}, 120_000);
afterAll(async () => { if (db) await db.close(); });

describe('student 360 permissions', () => {
  it('denies anon, students and admin-without-uid and exposes only authenticated EXECUTE', async () => {
    for (const actor of [{ uid: STUDENT_PROFILE, admin: false }, { uid: null, admin: false }, { uid: null, admin: true }]) {
      await asActor(db, actor);
      await expect(summary(A)).rejects.toThrow(/admin required/);
      await expect(page(A, 'attendance')).rejects.toThrow(/admin required/);
    }
    await asActor(db);
    const fns = await all(`select p.proname, p.prosecdef, array_to_string(p.proconfig, ',') as cfg,
        has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as auth,
        has_function_privilege('service_role', p.oid, 'execute') as svc, has_function_privilege('public', p.oid, 'execute') as pub
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'admin_student_360%' order by 1`);
    expect(fns.map((f) => [f.proname, f.prosecdef, f.anon, f.auth, f.svc, f.pub])).toEqual([
      ['admin_student_360', true, false, true, false, false],
      ['admin_student_360_history', true, false, true, false, false],
    ]);
    for (const f of fns) expect(f.cfg).toMatch(/search_path=""/);
  }, 60_000);

  it('fails closed on a missing, unknown or malformed request', async () => {
    await expect(summary(null)).rejects.toThrow(/invalid student/);
    await expect(summary(uuid(404))).rejects.toThrow(/student not found/);
    await expect(page(null, 'attendance')).rejects.toThrow(/invalid student/);
    await expect(page(uuid(404), 'attendance')).rejects.toThrow(/student not found/);
    await expect(page(A, 'grades')).rejects.toThrow(/invalid section/);
    await expect(page(A, null)).rejects.toThrow(/invalid section/);
    await expect(page(A, 'attendance', { before_at: '2026-11-01T00:00:00Z', before_id: null })).rejects.toThrow(/invalid cursor/);
    await expect(page(A, 'attendance', { before_at: null, before_id: uuid(1) })).rejects.toThrow(/invalid cursor/);
  }, 60_000);

  it('writes no audit rows for reads', async () => {
    const before = (await one(`select (select count(*) from public.operations_audit) + (select count(*) from public.student_registry_audit) as n`)).n;
    await summary(A);
    for (const s of SECTIONS) await page(A, s);
    const after = (await one(`select (select count(*) from public.operations_audit) + (select count(*) from public.student_registry_audit) as n`)).n;
    expect(after).toBe(before);
  }, 60_000);
});

describe('student 360 identity bridging and isolation', () => {
  it('returns only the selected student rows in every section', async () => {
    for (const s of SECTIONS) {
      const a = await page(A, s, null, 50);
      expect(a.items.map((i) => i.id).sort(), s).toEqual([...idsA[s]].sort());
      const b = await page(B, s, null, 50);
      expect(b.items.map((i) => i.id).sort(), s).toEqual([...idsB[s]].sort());
    }
  }, 60_000);

  it('bridges learning data only through students.account_profile_id and never falls back when it is NULL', async () => {
    const s = await summary(C);
    expect(s.account).toEqual({ linked: false, suspended: false });
    for (const section of ['assignments', 'questions']) {
      const p = await page(C, section);
      expect(p).toMatchObject({ section, available: false, reason: 'account_not_linked', total: null, items: [], has_more: false, next_cursor: null });
    }
    expect(s.counts.assignments).toBeNull();
    expect(s.counts.questions).toBeNull();
    // Operational sections keyed by students.id still work without an account link.
    expect((await page(C, 'attendance')).total).toBe(1);
    expect((await summary(A)).account).toEqual({ linked: true, suspended: false });
  }, 60_000);

  it('summarizes learning, submissions and redo status for the linked account', async () => {
    const a = await page(A, 'assignments');
    expect(a.items).toHaveLength(1);
    expect(a.items[0]).toMatchObject({ title: '쎈 3단원', attempts: 1, latest: { attempt_no: 1, status: 'needs_revision' }, redo_required: 1 });
    const q = await page(A, 'questions');
    expect(q.items[0]).toMatchObject({ category: '기타', status: 'open', assignment_title: '쎈 3단원' });
    const sessions = await page(A, 'sessions');
    expect(sessions.items[0]).toMatchObject({ homework_status: 'partial', checkout: { goal_status: 'partial', redo_result: 'needs_help' },
      intervention: { blocked_type: 'concept', actual_progress: '2단원 예제', next_first_action: '개념 복습' }, intervention_count: 1 });
    const plans = await page(A, 'plans');
    expect(plans.items[0]).toMatchObject({ status: 'draft', item_count: 1, redo_items: 1, submitted_items: 0, confirmed_items: 0 });
  }, 60_000);

  it('normalizes attendance with makeup, consultation history and dry-run parent messages', async () => {
    const att = await page(A, 'attendance');
    expect(att.items[0]).toMatchObject({ status: 'absent', has_absence_reason: true, makeup: { status: 'planned', method: 'in_person' } });
    const adm = await page(A, 'admissions');
    expect(adm.items[0]).toMatchObject({ source: 'web_form', state: 'enrolled', history_total: 2 });
    expect(adm.items[0].history.map((h) => [h.from_state, h.to_state, h.actor_kind])).toEqual([[null, 'new', 'service'], ['decision_pending', 'enrolled', 'admin']]);
    const msg = await page(A, 'messages');
    expect(msg.items[0]).toMatchObject({ message_type: 'absent', status: 'sent', dry_run: true, provider: 'dry_run', attempts: 1 });
  }, 60_000);

  it('never returns internal notes, raw intake, message bodies or recipient phones', async () => {
    const payload = JSON.stringify([await summary(A), ...await Promise.all(SECTIONS.map((s) => page(A, s, null, 50)))]);
    expect(payload).not.toContain(SECRET);
    for (const banned of ['01055556666', '01077778888', '"note"', '"intake"', '"guardian_phone"', '"rendered_body"', '"recipient_phone_last4"',
      '"internal_note"', '"owner_note"', '"blocked_note"', '"manual_followup_note"', '"absence_reason"', '"body"', '"answer_body"', '"description"']) {
      expect(payload).not.toContain(banned);
    }
  }, 60_000);
});

describe('student 360 summary', () => {
  it('shows basic info, primary guardian, honest unconnected score/payment sources and section counts', async () => {
    const s = await summary(A);
    expect(s.student).toMatchObject({ id: A, name: '가학생', grade: '중2', school: '테스트중', status: 'active', is_test_data: false, registered_on: '2026-03-02' });
    expect(s.guardian).toEqual({ name: '어머니', phone: '010-1111-2222' });
    expect(s.sources).toEqual({ scores: 'not_connected', payments: 'not_connected' });
    expect(s.counts).toEqual({ attendance: 1, sessions: 1, plans: 1, assignments: 1, questions: 1, admissions: 1, messages: 1 });
    expect(s.current).toMatchObject({ planned_makeups: 1, open_questions: 1, redo_pending: 1 });
  }, 60_000);

  it('lists every enrollment (active first) with the class group full recurring schedule', async () => {
    const student = await createStudent('라학생');
    const mk = async (name) => {
      const course = (await one(`insert into public.courses (name) values ($1) returning id`, [name])).id;
      const group = (await one(`insert into public.class_groups (course_id, name) values ($1, $2) returning id`, [course, name + '반'])).id;
      return { course, group };
    };
    const old = await mk('중1 기본');
    const cur = await mk('중2 심화');
    await one(`select public.admin_create_class_schedule($1, 1, '15:00', 60, 6, 10, 15, '2026-01-01', null) as id`, [old.group]);
    const wed = (await one(`select public.admin_create_class_schedule($1, 3, '16:00', 90, 8, 10, 15, '2026-01-01', null) as id`, [cur.group])).id;
    const fri = (await one(`select public.admin_create_class_schedule($1, 5, '18:30', 90, 8, 10, 15, '2026-01-01', null) as id`, [cur.group])).id;
    const mon = (await one(`select public.admin_create_class_schedule($1, 1, '19:00', 60, 8, 10, 15, '2026-01-01', null) as id`, [cur.group])).id;
    const { revision } = await one(`select revision from public.class_schedules where id=$1`, [mon]);
    await db.query(`select public.admin_deactivate_class_schedule($1, $2)`, [mon, revision]);
    await db.query(`insert into public.enrollments (student_id, course_id, class_group_id, status, enrolled_on, ended_on) values ($1, $2, $3, 'completed', '2025-03-01', '2025-12-31')`, [student, old.course, old.group]);
    await db.query(`insert into public.enrollments (student_id, course_id, class_group_id, status, enrolled_on) values ($1, $2, $3, 'active', '2026-01-05')`, [student, cur.course, cur.group]);
    const s = await summary(student);
    expect(s.enrollments.map((e) => [e.status, e.course.name, e.class_group.name])).toEqual([
      ['active', '중2 심화', '중2 심화반'], ['completed', '중1 기본', '중1 기본반'],
    ]);
    expect(s.enrollments[0].schedules.map((x) => [x.schedule_id, x.iso_weekday, x.local_start_time, x.duration_minutes, x.active])).toEqual([
      [wed, 3, '16:00', 90, true], [fri, 5, '18:30', 90, true], [mon, 1, '19:00', 60, false],
    ]);
    expect(s.enrollments_total).toBe(2);
    expect(s.enrollments[1].schedules).toHaveLength(1);
  }, 60_000);
});

describe('student 360 pagination', () => {
  it('pages >page-size mixed history with a stable keyset: every row once, deterministic order, consistent totals', async () => {
    const student = await createStudent('마학생');
    const statuses = ['scheduled', 'present', 'late', 'absent', 'excused'];
    for (let i = 0; i < 53; i += 1) {
      const status = statuses[i % 5];
      // attendance_records is unique per (student, scheduled_at), so ties are covered by the messages test.
      const at = new Date(Date.UTC(2026, 8, 1, 7) + i * 86_400_000).toISOString();
      await raw(`insert into public.attendance_records (student_id, scheduled_at, status, checked_in_at, created_by, updated_by)
        values ($1, $2::timestamptz, $3, case when $3 in ('present', 'late') then $2::timestamptz end, $4, $4)`, [student, at, status, ADMIN]);
    }
    const expected = (await all(`select id from public.attendance_records where student_id=$1 order by scheduled_at desc, id desc`, [student])).map((r) => r.id);
    const pages = await drain(student, 'attendance', 20);
    expect(pages.map((p) => p.items.length)).toEqual([20, 20, expected.length - 40]);
    expect(pages.flatMap((p) => p.items.map((i) => i.id))).toEqual(expected);
    for (const p of pages) expect(p.total).toBe(expected.length);
    expect(pages.map((p) => p.has_more)).toEqual([true, true, false]);
    expect(pages.at(-1).next_cursor).toBeNull();
    expect((await summary(student)).counts.attendance).toBe(expected.length);
    // Re-reading the same cursor gives the same page.
    expect((await page(student, 'attendance', pages[0].next_cursor, 20)).items.map((i) => i.id)).toEqual(pages[1].items.map((i) => i.id));
  }, 120_000);

  it('pages messages that share created_at by id and bounds the page size', async () => {
    const student = await createStudent('바학생');
    for (let i = 0; i < 25; i += 1) {
      await raw(`insert into public.parent_messages (student_id, message_type, template_code, template_version, rendered_body, status, idempotency_key, created_at)
        values ($1, $2, 'attendance_present', 1, 'x', $3, $4, '2026-11-20T00:00:00Z')`, [student, i % 2 ? 'present' : 'late', ['draft', 'queued', 'cancelled'][i % 3], `pg-${i}`]);
    }
    const expected = (await all(`select id from public.parent_messages where student_id=$1 order by created_at desc, id desc`, [student])).map((r) => r.id);
    const pages = await drain(student, 'messages', 10);
    expect(pages.flatMap((p) => p.items.map((i) => i.id))).toEqual(expected);
    expect(pages.map((p) => p.limit)).toEqual([10, 10, 10]);
    const big = await page(student, 'messages', null, 500);
    expect(big.limit).toBe(50);
    expect(big.items).toHaveLength(25);
    const dflt = await page(student, 'messages');
    expect(dflt.limit).toBe(20);
    await expect(page(student, 'messages', null, 0)).rejects.toThrow(/invalid limit/);
  }, 60_000);
});
