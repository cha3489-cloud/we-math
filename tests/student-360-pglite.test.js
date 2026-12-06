import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsDb, asActor, OPS_MIGRATIONS, ADMIN, STUDENT_PROFILE, OTHER_PROFILE } from './helpers/ops-db.js';

// Phase 2 학생 360도 통합 상세: one admin-only summary RPC plus one keyset-paged history RPC per
// section. Rows are seeded straight into the real tables (triggers off) so every section can be
// populated for two students at once and checked for cross-student isolation and leakage.
const MIGRATION = '20261206000000_student_360_detail.sql';
const SECTIONS = ['attendance', 'sessions', 'plans', 'enrollments', 'assignments', 'submissions', 'questions', 'admissions', 'admission_events', 'messages'];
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
  `select public.admin_student_360_history($1, $2, $3::timestamptz, $4::text, $5) as v`,
  [id, section, cursor?.before_at ?? null, cursor?.before_id ?? null, limit],
)).v;
async function drain(id, section, limit = 20) {
  const pages = [];
  let cursor = null;
  for (let i = 0; i < 40; i += 1) {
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
async function newProfile() {
  const id = uuid(900000 + (seq += 1));
  await db.query(`insert into public.profiles (id, name) values ($1, '추가계정')`, [id]);
  return id;
}
async function newCourse(label) {
  const course = (await one(`insert into public.courses (name) values ($1) returning id`, [`${label}-${seq += 1}`])).id;
  const group = (await one(`insert into public.class_groups (course_id, name) values ($1, 'A반') returning id`, [course])).id;
  return { course, group };
}
const enroll = async (student, { status = 'active', createdAt = null, course = null } = {}) => {
  const c = course || await newCourse('과정');
  return (await raw(`insert into public.enrollments (student_id, course_id, class_group_id, status, enrolled_on, ended_on, created_by, updated_by, created_at)
    values ($1, $2, $3, $4, '2026-01-05', case when $4 = 'active' then null else '2026-06-30'::date end, $5, $5, coalesce($6::timestamptz, now())) returning id`,
  [student, c.course, c.group, status, ADMIN, createdAt]))[0].id;
};
async function convertedInquiry(student, createdAt) {
  const enrollment = await enroll(student, { status: 'completed', createdAt: '2020-01-01T00:00:00Z' });
  return (await raw(`insert into public.admission_inquiries (source, source_key, source_fingerprint, state, student_name, grade, guardian_name, guardian_phone, intake, note,
      converted_student_id, converted_enrollment_id, converted_at, converted_by, created_at)
    values ('web_form', gen_random_uuid(), repeat('a', 64), 'enrolled', '상담학생', '중2', '어머니', '01077778888', $2::jsonb, $3, $1, $4, $5, $6, $5) returning id`,
  [student, JSON.stringify({ learningType: `대형학원 ${SECRET}` }), `상담 메모 ${SECRET}`, enrollment, createdAt, ADMIN]))[0].id;
}
const auditEvent = async (inquiry, occurredAt, from = 'new', to = 'contacted') => (await raw(
  `insert into public.operations_audit (entity, entity_id, action, before_data, after_data, actor_id, actor_kind, occurred_at)
   values ('admission_inquiries', $1, 'UPDATE', $2::jsonb, $3::jsonb, $4, 'admin', $5) returning id::text as id`,
  [inquiry, JSON.stringify({ state: from, note: `메모 ${SECRET}`, guardian_phone: '01077778888' }),
    JSON.stringify({ state: to, note: `메모 ${SECRET}`, intake: { x: SECRET } }), ADMIN, occurredAt]))[0].id;

// One check-in with checkout and intervention, every free-text column holding SECRET.
async function seedSession(student, by, lessonDate, submittedAt) {
  const checkin = (await raw(`insert into public.session_checkins (request_id, student_id, lesson_date, homework_status, first_focus, caution, problem_refs, submitted_by, submitted_at)
    values (gen_random_uuid(), $1, $2::date, 'partial', 'concept', 'redo', $3, $4, $5) returning id`, [student, lessonDate, `쎈 12번 ${SECRET}`, by, submittedAt]))[0].id;
  await raw(`insert into public.session_checkouts (request_id, checkin_id, student_id, lesson_date, goal_status, redo_result, next_problem_refs, submitted_by)
    values (gen_random_uuid(), $1, $2, $3::date, 'partial', 'needs_help', $4, $5)`, [checkin, student, lessonDate, `다음 13번 ${SECRET}`, by]);
  await raw(`insert into public.session_interventions (request_id, checkin_id, student_id, lesson_date, actual_progress, blocked_type, blocked_note, redo_result, next_first_action, confirmed_homework, recorded_by)
    values (gen_random_uuid(), $1, $2, $3::date, $4, 'concept', $5, 'needs_help', $6, $7, $8)`,
  [checkin, student, lessonDate, `2단원 예제 ${SECRET}`, `막힘 메모 ${SECRET}`, `개념 복습 ${SECRET}`, `숙제 확인 ${SECRET}`, ADMIN]);
  return checkin;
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
  ids.sessions.push(await seedSession(student, profile || ADMIN, at(3), at(3)));
  const msg = (await raw(`insert into public.parent_messages (student_id, message_type, template_code, template_version, rendered_body, recipient_label, recipient_phone_last4, status, idempotency_key, dry_run, sent_at, created_at)
    values ($1, 'absent', 'attendance_absent', 1, $2, '어머니', '4321', 'sent', $3, true, $4, $4) returning id`, [student, `본문 ${SECRET}`, `k-${++seq}`, at(4)]))[0].id;
  ids.messages.push(msg);
  await raw(`insert into private.parent_message_recipients (message_id, phone) values ($1, '01055556666')`, [msg]);
  await raw(`insert into public.message_delivery_attempts (message_id, provider, attempt_no, status, lease_expires_at, completed_at) values ($1, 'dry_run', 1, 'delivered', $2, $2)`, [msg, at(4)]);
  const course = await newCourse(`과정-${base}`);
  const enrollment = (await one(`insert into public.enrollments (student_id, course_id, class_group_id) values ($1, $2, $3) returning id`, [student, course.course, course.group])).id;
  ids.enrollments.push(enrollment);
  const adm = (await raw(`insert into public.admission_inquiries (source, source_key, source_fingerprint, state, student_name, grade, guardian_name, guardian_phone, intake, note,
      converted_student_id, converted_enrollment_id, converted_at, converted_by, created_by, created_at)
    select 'web_form', gen_random_uuid(), repeat('a', 64), 'enrolled', '상담학생', '중2', '어머니', '01077778888', $2::jsonb, $3,
      $1, $6, $4, $5, null, $4 returning id`,
  [student, JSON.stringify({ learningType: `대형학원 ${SECRET}` }), `상담 메모 ${SECRET}`, at(5), ADMIN, enrollment]))[0].id;
  ids.admissions.push(adm);
  ids.admission_events.push(...(await raw(`insert into public.operations_audit (entity, entity_id, action, before_data, after_data, actor_id, actor_kind, occurred_at) values
    ('admission_inquiries', $1, 'INSERT', null, $5::jsonb, null, 'service', $2),
    ('admission_inquiries', $1, 'UPDATE', '{"state":"decision_pending"}', '{"state":"enrolled"}', $3, 'admin', $4) returning id::text as id`,
  [adm, at(5), ADMIN, at(6), JSON.stringify({ state: 'new', note: `메모 ${SECRET}`, guardian_phone: '01077778888' })])).map((r) => r.id));
  if (profile) {
    const assignment = (await raw(`insert into public.assignments (student_id, created_by, title, description, created_at) values ($1, $2, '쎈 3단원', $3, $4) returning id`,
      [profile, ADMIN, `과제 설명 ${SECRET}`, at(7)]))[0].id;
    ids.assignments.push(assignment);
    const sub = (await raw(`insert into public.submissions (assignment_id, student_id, attempt_no, status, body, file_paths, submitted_at)
      values ($1, $2, 1, 'needs_revision', $3, $4, $5) returning id`, [assignment, profile, `풀이 ${SECRET}`, [`${profile}/${assignment}/${SECRET}.png`], at(8)]))[0].id;
    ids.submissions.push(sub);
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
      await expect(page(A, 'admission_events')).rejects.toThrow(/admin required/);
    }
    await asActor(db);
    const fns = await all(`select p.proname, p.prosecdef, array_to_string(p.proconfig, ',') as cfg, pg_get_function_identity_arguments(p.oid) as args,
        has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as auth,
        has_function_privilege('service_role', p.oid, 'execute') as svc, has_function_privilege('public', p.oid, 'execute') as pub
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'admin_student_360%' order by 1`);
    expect(fns.map((f) => [f.proname, f.args, f.prosecdef, f.anon, f.auth, f.svc, f.pub])).toEqual([
      ['admin_student_360', 'p_student_id uuid', true, false, true, false, false],
      ['admin_student_360_history', 'p_student_id uuid, p_section text, p_before_at timestamp with time zone, p_before_id text, p_limit integer', true, false, true, false, false],
    ]);
    for (const f of fns) expect(f.cfg).toMatch(/search_path=""/);
  }, 60_000);

  it('keeps every private helper unexecutable by API roles and the private schema closed', async () => {
    const helpers = await all(`select p.proname, p.prosecdef, array_to_string(p.proconfig, ',') as cfg,
        has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as auth,
        has_function_privilege('service_role', p.oid, 'execute') as svc, has_function_privilege('public', p.oid, 'execute') as pub
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'private' and p.proname like 'student_360%' order by 1`);
    expect(helpers.length).toBeGreaterThanOrEqual(3);
    for (const h of helpers) {
      expect([h.proname, h.anon, h.auth, h.svc, h.pub]).toEqual([h.proname, false, false, false, false]);
      expect(h.cfg, h.proname).toMatch(/search_path=""/);
    }
    const schema = await one(`select has_schema_privilege('anon','private','usage') a, has_schema_privilege('authenticated','private','usage') u,
      has_schema_privilege('service_role','private','usage') s, has_schema_privilege('public','private','usage') p`);
    expect(schema).toEqual({ a: false, u: false, s: false, p: false });
  }, 60_000);

  it('fails closed on a missing, unknown or malformed request without leaking SQL cast errors', async () => {
    await expect(summary(null)).rejects.toThrow(/invalid student/);
    await expect(summary(uuid(404))).rejects.toThrow(/student not found/);
    await expect(page(null, 'attendance')).rejects.toThrow(/invalid student/);
    await expect(page(uuid(404), 'attendance')).rejects.toThrow(/student not found/);
    await expect(page(A, 'grades')).rejects.toThrow(/invalid section/);
    await expect(page(A, null)).rejects.toThrow(/invalid section/);
    await expect(page(A, 'attendance', { before_at: '2026-11-01T00:00:00Z', before_id: null })).rejects.toThrow(/invalid cursor/);
    await expect(page(A, 'attendance', { before_at: null, before_id: uuid(1) })).rejects.toThrow(/invalid cursor/);
    // UUID sections take only a canonical UUID; the audit-event section only a positive bigint.
    for (const [section, bad] of [['attendance', '12'], ['enrollments', 'not-a-uuid'], ['submissions', `${uuid(1)} `],
      ['admission_events', uuid(1)], ['admission_events', '-1'], ['admission_events', '0'], ['admission_events', '1.5'],
      ['admission_events', '99999999999999999999'], ['admission_events', '9223372036854775808'], ['admission_events', ''],
      ['admission_events', 'abc'], ['admission_events', ' 1'], ['admission_events', '1 '], ['admission_events', '+1'], ['admission_events', '01'],
      ['admission_events', '1e3'], ['admission_events', '1.0'], ['admission_events', '-9223372036854775808'], ['admission_events', '9'.repeat(400)],
      ['admission_events', '18446744073709551615'], ['admission_events', '1;select 1']]) {
      const err = await page(A, section, { before_at: '2026-11-01T00:00:00Z', before_id: bad }).then(() => null, (e) => e);
      expect(err?.message, `${section} ${bad}`).toMatch(/^invalid cursor$/);
      expect(err.code).toBe('22023');
    }
    expect((await page(A, 'admission_events', { before_at: '2099-01-01T00:00:00Z', before_id: '9223372036854775807' })).items.length).toBe(2);
  }, 60_000);

  it('validates the bigint cursor with nested IFs so no cast can run before the regex check', async () => {
    const src = (await one(`select p.prosrc from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='private' and p.proname='student_360_history_raw'`)).prosrc;
    const block = src.slice(src.indexOf("if p_section = 'admission_events' then"), src.indexOf('v_before_big := p_before_id::bigint;'));
    // The regex check is its own IF; nothing in the same condition casts the value.
    const regexIf = block.match(/if p_before_id !~ '\^\[1-9\]\[0-9\]\{0,18\}\$' then\s*raise exception 'invalid cursor' using errcode = '22023';\s*end if;/);
    expect(regexIf, block).not.toBeNull();
    expect(block.indexOf('::numeric')).toBeGreaterThan(block.indexOf(regexIf[0]) + regexIf[0].length);
    expect(block).not.toMatch(/\bor\s+p_before_id::/i);
    expect(block).not.toMatch(/\band\s+p_before_id::/i);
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
    for (const section of ['assignments', 'submissions', 'questions']) {
      const p = await page(C, section);
      expect(p).toMatchObject({ section, available: false, reason: 'account_not_linked', total: null, items: [], has_more: false, next_cursor: null });
      expect(s.counts[section], section).toBeNull();
    }
    // Operational sections keyed by students.id still work without an account link.
    expect((await page(C, 'attendance')).total).toBe(1);
    expect((await page(C, 'admission_events')).total).toBe(2);
    expect((await summary(A)).account).toEqual({ linked: true, suspended: false });
  }, 60_000);

  it('summarizes learning, submissions and redo status for the linked account', async () => {
    const a = await page(A, 'assignments');
    expect(a.items).toHaveLength(1);
    expect(a.items[0]).toMatchObject({ title: '쎈 3단원', attempts: 1, latest: { attempt_no: 1, status: 'needs_revision' }, redo_required: 1 });
    const subs = await page(A, 'submissions');
    expect(subs.items).toEqual([{ id: idsA.submissions[0], assignment_id: idsA.assignments[0], assignment_title: '쎈 3단원', attempt_no: 1,
      status: 'needs_revision', submitted_at: expect.any(String), reviewed_at: null, has_feedback: true, redo_required: 1 }]);
    const q = await page(A, 'questions');
    expect(q.items[0]).toMatchObject({ category: '기타', status: 'open', assignment_title: '쎈 3단원' });
    const plans = await page(A, 'plans');
    expect(plans.items[0]).toMatchObject({ status: 'draft', item_count: 1, redo_items: 1, submitted_items: 0, confirmed_items: 0 });
  }, 60_000);

  it('returns session history as enumerated status, counts and dates only', async () => {
    const sessions = await page(A, 'sessions');
    expect(sessions.items[0]).toEqual({
      id: idsA.sessions[0], lesson_date: expect.any(String), submitted_at: expect.any(String),
      homework_status: 'partial', first_focus: 'concept', caution: 'redo', plan_response: null,
      checkout: { goal_status: 'partial', submitted_at: expect.any(String) },
      intervention: { blocked_type: 'concept', recorded_at: expect.any(String) },
      intervention_count: 1,
    });
  }, 60_000);

  it('normalizes attendance with makeup, consultation history and dry-run parent messages', async () => {
    const att = await page(A, 'attendance');
    expect(att.items[0]).toMatchObject({ status: 'absent', has_absence_reason: true, makeup: { status: 'planned', method: 'in_person' } });
    const adm = await page(A, 'admissions');
    expect(adm.items[0]).toMatchObject({ source: 'web_form', state: 'enrolled', history_total: 2 });
    expect(adm.items[0]).not.toHaveProperty('history');
    const events = await page(A, 'admission_events');
    expect(events.items.map((h) => [h.inquiry_id, h.inquiry_source, h.action, h.from_state, h.to_state, h.actor_kind])).toEqual([
      [idsA.admissions[0], 'web_form', 'UPDATE', 'decision_pending', 'enrolled', 'admin'], [idsA.admissions[0], 'web_form', 'INSERT', null, 'new', 'service'],
    ]);
    expect(Object.keys(events.items[0]).sort()).toEqual(['action', 'actor_kind', 'from_state', 'id', 'inquiry_id', 'inquiry_source', 'occurred_at', 'to_state']);
    const msg = await page(A, 'messages');
    expect(msg.items[0]).toMatchObject({ message_type: 'absent', status: 'sent', dry_run: true, provider: 'dry_run', attempts: 1 });
  }, 60_000);

  it('never returns internal notes, raw intake, free text, message bodies, file paths or recipient phones', async () => {
    const payload = JSON.stringify([await summary(A), ...await Promise.all(SECTIONS.map((s) => page(A, s, null, 50)))]);
    expect(payload).not.toContain(SECRET);
    for (const banned of ['01055556666', '01077778888', '"note"', '"intake"', '"guardian_phone"', '"rendered_body"', '"recipient_phone_last4"',
      '"internal_note"', '"owner_note"', '"blocked_note"', '"manual_followup_note"', '"absence_reason"', '"body"', '"answer_body"', '"description"',
      '"problem_refs"', '"next_problem_refs"', '"actual_progress"', '"next_first_action"', '"confirmed_homework"', '"file_paths"', '"comment"',
      '"before_data"', '"after_data"', '"actor_id"', '"device_id"', '.png']) {
      expect(payload, banned).not.toContain(banned);
    }
  }, 60_000);
});

describe('student 360 message failure reasons', () => {
  it('never returns the raw provider failure_code, only an allowlisted reason or unknown', async () => {
    const T = await createStudent('실패알림');
    const leaky = '010-9876-5432 홍길동 token=sk_live_SECRETKEY';
    const mk = async (code, i) => (await raw(`insert into public.parent_messages (student_id, message_type, template_code, template_version, rendered_body, status, idempotency_key, failed_at, failure_code, created_at)
      values ($1, 'absent', 'attendance_absent', 1, 'x', 'failed', $2, $3, $4, $3) returning id`, [T, `fail-${seq += 1}`, tie(i), code]))[0].id;
    const ids = { leaky: await mk(leaky, 0), retry: await mk('retry_exhausted', 1), provider: await mk('provider_failed', 2), noPhone: await mk('no_primary_guardian_phone', 3),
      near: await mk('retry_exhausted ', 4) };
    const p = await page(T, 'messages', null, 50);
    const byId = Object.fromEntries(p.items.map((i) => [i.id, i]));
    expect(Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, byId[id].failure_reason]))).toEqual({
      leaky: 'unknown', retry: 'retry_exhausted', provider: 'provider_failed', noPhone: 'no_primary_guardian_phone', near: 'unknown',
    });
    for (const item of p.items) expect(item).not.toHaveProperty('failure_code');
    const payload = JSON.stringify([p, await summary(T)]);
    for (const banned of ['010-9876-5432', '01098765432', '홍길동', 'SECRETKEY', 'token=', '"failure_code"']) expect(payload, banned).not.toContain(banned);
    // A message that has not failed has no reason at all.
    const ok = (await page(A, 'messages')).items[0];
    expect(ok.failure_reason).toBeNull();
  }, 60_000);
});

describe('student 360 summary', () => {
  it('shows basic info, primary guardian, honest unconnected score/payment sources and section counts', async () => {
    const s = await summary(A);
    expect(s.student).toMatchObject({ id: A, name: '가학생', grade: '중2', school: '테스트중', status: 'active', is_test_data: false, registered_on: '2026-03-02' });
    expect(s.guardian).toEqual({ name: '어머니', phone: '010-1111-2222' });
    expect(s.sources).toEqual({ scores: 'not_connected', payments: 'not_connected' });
    expect(s.counts).toEqual({ attendance: 1, sessions: 1, plans: 1, enrollments: 1, assignments: 1, submissions: 1, questions: 1, admissions: 1, admission_events: 2, messages: 1 });
    expect(s.current).toMatchObject({ planned_makeups: 1, open_questions: 1, redo_pending: 1 });
  }, 60_000);

  it('shows current enrollments with the full recurring schedule and leaves the rest to the paged enrollment history', async () => {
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
    expect(s.enrollments.map((e) => [e.status, e.course.name, e.class_group.name])).toEqual([['active', '중2 심화', '중2 심화반']]);
    expect(s.enrollments[0].schedules.map((x) => [x.schedule_id, x.iso_weekday, x.local_start_time, x.duration_minutes, x.active])).toEqual([
      [wed, 3, '16:00', 90, true], [fri, 5, '18:30', 90, true], [mon, 1, '19:00', 60, false],
    ]);
    expect(s.enrollments_total).toBe(2);
    expect(s.active_enrollments_total).toBe(1);
    const history = await page(student, 'enrollments');
    expect(history.total).toBe(2);
    expect(history.items.map((e) => e.status).sort()).toEqual(['active', 'completed']);
    expect(history.items.find((e) => e.status === 'completed').schedules).toHaveLength(1);
  }, 60_000);
});

// Seeds `n` rows of one section for `student` (and the same shape for `other`, at the same
// timestamps) with groups of 4 sharing a sort timestamp. Returns the target student's ids.
const tie = (i) => new Date(Date.UTC(2026, 9, 1) + Math.floor(i / 4) * 3_600_000).toISOString();
const SEEDERS = {
  // attendance_records is unique per (student_id, scheduled_at), so this section cannot tie.
  attendance: async (s, _p, i) => (await raw(`insert into public.attendance_records (student_id, scheduled_at, status, created_by, updated_by)
    values ($1, $2, 'absent', $3, $3) returning id`, [s, new Date(Date.UTC(2026, 9, 1) + i * 86_400_000).toISOString(), ADMIN]))[0].id,
  sessions: async (s, p, i) => seedSession(s, p, new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10), tie(i)),
  plans: async (s, _p, i) => (await raw(`insert into public.daily_learning_plans (student_id, plan_date, source_revision, status, created_by, created_at)
    values ($1, '2026-10-01'::date + $2::int, 1, 'draft', $3, $4) returning id`, [s, i, ADMIN, tie(i)]))[0].id,
  enrollments: async (s, _p, i) => enroll(s, { status: ['active', 'completed', 'paused', 'withdrawn'][i % 4], createdAt: tie(i) }),
  assignments: async (_s, p, i) => (await raw(`insert into public.assignments (student_id, created_by, title, created_at) values ($1, $2, $3, $4) returning id`,
    [p, ADMIN, `과제 ${i}`, tie(i)]))[0].id,
  questions: async (_s, p, i) => (await raw(`insert into public.questions (student_id, category, body, created_at) values ($1, '기타', $2, $3) returning id`,
    [p, `질문 ${SECRET}`, tie(i)]))[0].id,
  admissions: async (s, _p, i) => convertedInquiry(s, tie(i)),
  messages: async (s, _p, i) => (await raw(`insert into public.parent_messages (student_id, message_type, template_code, template_version, rendered_body, status, idempotency_key, created_at)
    values ($1, 'present', 'attendance_present', 1, 'x', 'draft', $2, $3) returning id`, [s, `pg-${seq += 1}`, tie(i)]))[0].id,
};
const ORDER_SQL = {
  attendance: `select id::text from public.attendance_records where student_id=$1 order by scheduled_at desc, id desc`,
  sessions: `select id::text from public.session_checkins where student_id=$1 order by submitted_at desc, id desc`,
  plans: `select id::text from public.daily_learning_plans where student_id=$1 order by created_at desc, id desc`,
  enrollments: `select id::text from public.enrollments where student_id=$1 order by created_at desc, id desc`,
  assignments: `select id::text from public.assignments where student_id=$2 order by created_at desc, id desc`,
  submissions: `select s.id::text from public.submissions s where s.student_id=$2 order by s.submitted_at desc, s.id desc`,
  questions: `select id::text from public.questions where student_id=$2 order by created_at desc, id desc`,
  admissions: `select id::text from public.admission_inquiries where converted_student_id=$1 order by created_at desc, id desc`,
  admission_events: `select au.id::text from public.operations_audit au join public.admission_inquiries i on i.id = au.entity_id
    where au.entity='admission_inquiries' and i.converted_student_id=$1 order by au.occurred_at desc, au.id desc`,
  messages: `select id::text from public.parent_messages where student_id=$1 order by created_at desc, id desc`,
};
const SORT_KEY = { attendance: 'scheduled_at', sessions: 'submitted_at', plans: 'created_at', enrollments: 'created_at', assignments: 'created_at',
  submissions: 'submitted_at', questions: 'created_at', admissions: 'created_at', admission_events: 'occurred_at', messages: 'created_at' };

async function expectFullyReachable(section, student, profile, seeded, foreign, limit) {
  const byProfile = ORDER_SQL[section].includes('$2');
  const expected = (await all(ORDER_SQL[section].replace('$2', '$1'), [byProfile ? profile : student])).map((r) => r.id);
  expect(new Set(expected), section).toEqual(new Set(seeded));
  const pages = await drain(student, section, limit);
  const got = pages.flatMap((p) => p.items.map((i) => String(i.id)));
  expect(got, section).toEqual(expected);
  expect(new Set(got).size, section).toBe(seeded.length);
  for (const id of foreign) expect(got, section).not.toContain(id);
  for (const p of pages) { expect(p.total, section).toBe(seeded.length); expect(p.items.length).toBeLessThanOrEqual(limit); }
  expect(pages.at(-1).has_more).toBe(false);
  expect(pages.at(-1).next_cursor).toBeNull();
  expect(pages.slice(0, -1).every((p) => p.has_more && p.items.length === limit), section).toBe(true);
  const keys = pages.flatMap((p) => p.items.map((i) => [Date.parse(i[SORT_KEY[section]]), String(i.id)]));
  for (let i = 1; i < keys.length; i += 1) expect(keys[i - 1][0] >= keys[i][0], `${section} desc @${i}`).toBe(true);
  if (section !== 'attendance') expect(new Set(keys.map((k) => k[0])).size, `${section} ties`).toBeLessThan(keys.length);
  const summaryCount = (await summary(student)).counts[section];
  expect(summaryCount, section).toBe(seeded.length);
  return pages;
}

describe('student 360 pagination: every section fully reachable', () => {
  for (const section of Object.keys(SEEDERS)) {
    it(`drains ${section} past the page size with timestamp ties, once each, no cross-student rows`, async () => {
      const [pT, pO] = [await newProfile(), await newProfile()];
      const T = await createStudent(`${section}-대상`, { profile: pT });
      const O = await createStudent(`${section}-다른`, { profile: pO });
      const seeded = []; const foreign = [];
      for (let i = 0; i < 23; i += 1) { seeded.push(await SEEDERS[section](T, pT, i)); foreign.push(await SEEDERS[section](O, pO, i)); }
      await expectFullyReachable(section, T, pT, seeded, foreign, 10);
    }, 120_000);
  }

  it('reaches every one of >100 mixed active/historical enrollments in a stable order', async () => {
    const T = await createStudent('수강많음');
    const O = await createStudent('수강다른');
    const seeded = []; const foreign = [];
    const course = await newCourse('공유과정');
    for (let i = 0; i < 105; i += 1) {
      seeded.push(await enroll(T, { status: i % 7 === 0 ? 'active' : 'completed', createdAt: tie(i), course }));
      if (i < 10) foreign.push(await enroll(O, { createdAt: tie(i), course }));
    }
    const pages = await expectFullyReachable('enrollments', T, null, seeded, foreign, 50);
    expect(pages.map((p) => p.items.length)).toEqual([50, 50, 5]);
    const s = await summary(T);
    expect(s.enrollments_total).toBe(105);
    expect(s.active_enrollments_total).toBe(15);
    expect(s.enrollments.every((e) => e.status === 'active')).toBe(true);
    // Re-reading the same cursor gives the same page.
    expect((await page(T, 'enrollments', pages[0].next_cursor, 50)).items.map((i) => i.id)).toEqual(pages[1].items.map((i) => i.id));
  }, 180_000);

  it('reaches every submission attempt across assignments, only through the account link', async () => {
    const [pT, pO] = [await newProfile(), await newProfile()];
    const T = await createStudent('제출대상', { profile: pT });
    const O = await createStudent('제출다른', { profile: pO });
    const U = await createStudent('제출미연결');
    const seeded = []; const foreign = [];
    for (let a = 0; a < 4; a += 1) {
      const [mine, theirs] = await Promise.all([pT, pO].map(async (p) => (await raw(
        `insert into public.assignments (student_id, created_by, title) values ($1, $2, $3) returning id`, [p, ADMIN, `과제 ${a}`]))[0].id));
      for (let n = 1; n <= 7; n += 1) {
        for (const [p, asg, bucket] of [[pT, mine, seeded], [pO, theirs, foreign]]) {
          const id = (await raw(`insert into public.submissions (assignment_id, student_id, attempt_no, status, body, submitted_at, reviewed_at)
            values ($1, $2, $3, $4::text::public.submission_status, $5, $6, case when $4::text = 'submitted' then null else $6::timestamptz end) returning id`,
          [asg, p, n, n === 7 ? 'submitted' : 'needs_revision', `풀이 ${SECRET}`, tie(n)]))[0].id;
          bucket.push(id);
          if (n === 2) {
            const fb = (await raw(`insert into public.feedback (submission_id, author_id, body) values ($1, $2, $3) returning id`, [id, ADMIN, `피드백 ${SECRET}`]))[0].id;
            await raw(`insert into public.feedback_items (feedback_id, problem_ref, review_tag, comment, redo_required) values
              ($1, '1', '계산·부호 확인', $2, true), ($1, '2', '계산·부호 확인', $2, true), ($1, '3', '계산·부호 확인', $2, false)`, [fb, `코멘트 ${SECRET}`]);
          }
        }
      }
    }
    const pages = await expectFullyReachable('submissions', T, pT, seeded, foreign, 10);
    const items = pages.flatMap((p) => p.items);
    expect(items.filter((i) => i.attempt_no === 2).map((i) => [i.has_feedback, i.redo_required])).toEqual(Array(4).fill([true, 2]));
    expect(items.filter((i) => i.attempt_no !== 2).every((i) => i.has_feedback === false && i.redo_required === 0)).toBe(true);
    expect(new Set(items.map((i) => i.assignment_title))).toEqual(new Set(['과제 0', '과제 1', '과제 2', '과제 3']));
    expect(JSON.stringify(items)).not.toContain(SECRET);
    expect((await page(U, 'submissions')).available).toBe(false);
  }, 180_000);

  it('reaches every one of >50 admission state events with ties, only for inquiries converted to this student', async () => {
    const T = await createStudent('상담많음');
    const O = await createStudent('상담다른');
    const [i1, i2] = [await convertedInquiry(T, tie(0)), await convertedInquiry(T, tie(1))];
    const other = await convertedInquiry(O, tie(0));
    const unconverted = (await raw(`insert into public.admission_inquiries (source, source_key, source_fingerprint, state, student_name, guardian_phone)
      values ('web_form', gen_random_uuid(), repeat('b', 64), 'new', '미전환', '01012345678') returning id`))[0].id;
    const seeded = []; const foreign = [];
    for (let i = 0; i < 30; i += 1) {
      seeded.push(await auditEvent(i1, tie(i)), await auditEvent(i2, tie(i)));
      foreign.push(await auditEvent(other, tie(i)), await auditEvent(unconverted, tie(i)));
    }
    const pages = await expectFullyReachable('admission_events', T, null, seeded, foreign, 20);
    expect(pages.map((p) => p.items.length)).toEqual([20, 20, 20]);
    expect(typeof pages[0].next_cursor.before_id).toBe('string');
    expect(JSON.stringify(pages)).not.toContain(SECRET);
    expect(JSON.stringify(pages)).not.toContain('01077778888');
    const capped = await drain(T, 'admission_events', 500);
    expect(capped.map((p) => p.items.length)).toEqual([50, 10]);
    expect((await summary(T)).counts.admission_events).toBe(60);
  }, 180_000);

  it('counts, totals and pages exactly the same admission STATE events and never non-state updates', async () => {
    const T = await createStudent('상태이벤트');
    const O = await createStudent('상태다른');
    const [i1, i2] = [await convertedInquiry(T, tie(0)), await convertedInquiry(T, tie(1))];
    const other = await convertedInquiry(O, tie(0));
    const ev = async (inquiry, at, action, before, after) => (await raw(
      `insert into public.operations_audit (entity, entity_id, action, before_data, after_data, actor_id, actor_kind, occurred_at)
       values ('admission_inquiries', $1, $2, $3::jsonb, $4::jsonb, $5, 'admin', $6) returning id::text as id`,
      [inquiry, action, before && JSON.stringify(before), after && JSON.stringify(after), ADMIN, at]))[0].id;
    const choice = (state, n) => ({ state, first_choice_schedule_id: uuid(n), note: `메모 ${SECRET}` });
    const STATES = ['new', 'contacted', 'consult_scheduled', 'consulted', 'decision_pending', 'enrolled', 'closed'];
    const state = { [i1]: [], [i2]: [] }; const nonState = [];
    for (const inq of [i1, i2]) state[inq].push(await ev(inq, tie(0), 'INSERT', null, { state: 'new' }));
    for (let i = 0; i < 28; i += 1) {
      for (const inq of [i1, i2]) {
        const from = STATES[i % 7]; const to = STATES[(i + 1) % 7];
        state[inq].push(await ev(inq, tie(i + 1), 'UPDATE', { state: from }, { state: to }));
        // Choice edit, same state: not a state event.
        nonState.push(await ev(inq, tie(i + 1), 'UPDATE', choice(to, i), choice(to, i + 1)));
      }
      await ev(other, tie(i + 1), 'UPDATE', { state: 'new' }, { state: 'contacted' });
    }
    // Malformed / unknown states are never state events.
    nonState.push(
      await ev(i1, tie(40), 'UPDATE', { state: 'new' }, { state: '010-1234-5678' }),
      await ev(i1, tie(40), 'UPDATE', { state: 'bogus' }, { state: 'new' }),
      await ev(i1, tie(40), 'UPDATE', null, { state: 'new' }),
      await ev(i1, tie(40), 'UPDATE', { state: 'new' }, {}),
      await ev(i2, tie(41), 'INSERT', null, { state: 'unknown_state' }),
      await ev(i2, tie(41), 'INSERT', null, {}),
    );
    const expected = [...state[i1], ...state[i2]];
    expect(expected.length).toBeGreaterThan(50);
    const pages = await drain(T, 'admission_events', 20);
    const got = pages.flatMap((p) => p.items.map((i) => i.id));
    expect(new Set(got)).toEqual(new Set(expected));
    expect(got).toHaveLength(expected.length);
    for (const id of nonState) expect(got).not.toContain(id);
    for (const p of pages) expect(p.total).toBe(expected.length);
    expect(pages.map((p) => p.items.length)).toEqual([20, 20, 18]);
    expect((await summary(T)).counts.admission_events).toBe(expected.length);
    const adm = await page(T, 'admissions', null, 50);
    const totals = Object.fromEntries(adm.items.map((i) => [i.id, i.history_total]));
    expect(totals).toEqual({ [i1]: state[i1].length, [i2]: state[i2].length });
    expect(totals[i1] + totals[i2]).toBe(expected.length);
    for (const item of pages.flatMap((p) => p.items)) {
      expect(item.to_state).not.toBeNull();
      if (item.action === 'UPDATE') { expect(item.from_state).not.toBeNull(); expect(item.from_state).not.toBe(item.to_state); }
      else expect(item.from_state).toBeNull();
    }
  }, 180_000);

  it('bounds the page size', async () => {
    const T = await createStudent('바학생');
    for (let i = 0; i < 25; i += 1) await SEEDERS.messages(T, null, i);
    const big = await page(T, 'messages', null, 500);
    expect(big.limit).toBe(50);
    expect(big.items).toHaveLength(25);
    const dflt = await page(T, 'messages');
    expect(dflt.limit).toBe(20);
    await expect(page(T, 'messages', null, 0)).rejects.toThrow(/invalid limit/);
  }, 60_000);
});

// Additive, PII-free indexes that back the per-student count and keyset queries.
const INDEXES = {
  session_checkins_student_submitted_idx: 'ON public.session_checkins USING btree (student_id, submitted_at DESC, id DESC)',
  daily_learning_plans_student_created_idx: 'ON public.daily_learning_plans USING btree (student_id, created_at DESC, id DESC)',
  assignments_student_created_idx: 'ON public.assignments USING btree (student_id, created_at DESC, id DESC)',
  admission_inquiries_converted_student_idx: 'ON public.admission_inquiries USING btree (converted_student_id, created_at DESC, id DESC) WHERE (converted_student_id IS NOT NULL)',
  parent_messages_student_created_idx: 'ON public.parent_messages USING btree (student_id, created_at DESC, id DESC)',
  enrollments_student_created_idx: 'ON public.enrollments USING btree (student_id, created_at DESC, id DESC)',
  submissions_student_submitted_idx: 'ON public.submissions USING btree (student_id, submitted_at DESC, id DESC)',
  class_schedules_class_group_idx: 'ON public.class_schedules USING btree (class_group_id)',
  operations_audit_admission_events_idx: "ON public.operations_audit USING btree (occurred_at DESC, id DESC, entity_id) WHERE (entity = 'admission_inquiries'::text)",
};
const PII = /\b(name|phone|note|body|intake|comment|title|description|guardian_phone|student_name|rendered_body|file_paths|problem_refs|actual_progress)\b/;

describe('student 360 supporting indexes', () => {
  it('creates exactly the additive keyset/count indexes with no PII columns', async () => {
    const rows = await all(`select indexname, indexdef from pg_indexes where schemaname='public' and indexname = any($1)`, [Object.keys(INDEXES)]);
    expect(Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef.replace(/^CREATE INDEX \S+ /, '')]))).toEqual(INDEXES);
    for (const r of rows) expect(r.indexdef.replace(/^CREATE INDEX \S+ ON \S+ USING btree /, ''), r.indexname).not.toMatch(PII);
  }, 60_000);

  it('lets the planner serve each keyset page from its index', async () => {
    const plans = {
      session_checkins_student_submitted_idx: `select id from public.session_checkins where student_id=$1 and (submitted_at, id) < ($2, $3::uuid) order by submitted_at desc, id desc limit 21`,
      daily_learning_plans_student_created_idx: `select id from public.daily_learning_plans where student_id=$1 and (created_at, id) < ($2, $3::uuid) order by created_at desc, id desc limit 21`,
      assignments_student_created_idx: `select id from public.assignments where student_id=$1 and (created_at, id) < ($2, $3::uuid) order by created_at desc, id desc limit 21`,
      admission_inquiries_converted_student_idx: `select id from public.admission_inquiries where converted_student_id=$1 and (created_at, id) < ($2, $3::uuid) order by created_at desc, id desc limit 21`,
      parent_messages_student_created_idx: `select id from public.parent_messages where student_id=$1 and (created_at, id) < ($2, $3::uuid) order by created_at desc, id desc limit 21`,
      enrollments_student_created_idx: `select id from public.enrollments where student_id=$1 and (created_at, id) < ($2, $3::uuid) order by created_at desc, id desc limit 21`,
      submissions_student_submitted_idx: `select id from public.submissions where student_id=$1 and (submitted_at, id) < ($2, $3::uuid) order by submitted_at desc, id desc limit 21`,
    };
    // PGlite runs with tiny tables and no ANALYZE statistics, so seq scans are disabled to ask
    // "is this index eligible for the query shape" rather than "is it cheapest on 10 rows".
    await db.exec(`set enable_seqscan = off; set enable_bitmapscan = off`);
    try {
      for (const [index, sql] of Object.entries(plans)) {
        const plan = (await all(`explain ${sql}`, [A, '2030-01-01T00:00:00Z', uuid(1)])).map((r) => r['QUERY PLAN']).join('\n');
        expect(plan, index).toContain(index);
        expect(plan, index).not.toMatch(/\bSort\b/);
      }
    } finally {
      await db.exec(`reset enable_seqscan; reset enable_bitmapscan`);
    }
  }, 60_000);

  it('serves the admission state-event page in (occurred_at, id) order from the partial index without a Sort', async () => {
    // Same shape as the admission_events branch of admin_student_360_history: eligible inquiry ids
    // are resolved first, then one ordered scan of the partial index with a keyset bound.
    const src = (await one(`select p.prosrc from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='private' and p.proname='student_360_history_raw'`)).prosrc;
    expect(src).toContain("where au.entity = 'admission_inquiries' and au.entity_id = any(v_inquiries)");
    expect(src).toContain('and (au.occurred_at, au.id) < (v_cursor_at, v_cursor_id)');
    expect(src).toContain('order by au.occurred_at desc, au.id desc');
    const sql = `select au.id from public.operations_audit au
      where au.entity = 'admission_inquiries' and au.entity_id = any($1::uuid[])
        and private.student_360_is_admission_state_event(au.action, au.before_data, au.after_data)
        and (au.occurred_at, au.id) < ($2::timestamptz, $3::bigint)
      order by au.occurred_at desc, au.id desc limit 21`;
    // Eligibility, not cost: with no statistics PGlite estimates ~1 candidate row and may prefer the
    // per-inquiry (entity, entity_id, occurred_at) index plus a Sort of that student's own audit rows.
    // Disabling seq scans, bitmap scans and sorts asks "does a sort-free ordered plan through the new
    // partial index exist for this exact shape". PGlite (PostgreSQL 17 in WASM), not native PostgreSQL.
    await db.exec(`set enable_seqscan = off; set enable_bitmapscan = off; set enable_sort = off`);
    try {
      for (const args of [[[uuid(1), uuid(2)], 'infinity', '9223372036854775807'], [[uuid(1)], '2026-10-01T00:00:00Z', '12']]) {
        const plan = (await all(`explain ${sql}`, args)).map((r) => r['QUERY PLAN']).join('\n');
        expect(plan).toContain('operations_audit_admission_events_idx');
        expect(plan).not.toMatch(/\bSort\b/);
        // The keyset bound is an index condition, not a post-scan filter.
        expect(plan).toMatch(/Index Cond: .*occurred_at/);
        expect(plan).toMatch(/Index Cond: .*entity_id = ANY/);
      }
    } finally {
      await db.exec(`reset enable_seqscan; reset enable_bitmapscan; reset enable_sort`);
    }
  }, 60_000);

  it('does not duplicate an existing operations_audit index', async () => {
    const defs = (await all(`select indexdef from pg_indexes where schemaname='public' and tablename='operations_audit'`)).map((r) => r.indexdef.replace(/^CREATE (UNIQUE )?INDEX \S+ /, ''));
    expect(new Set(defs).size).toBe(defs.length);
  }, 60_000);
});
