import { afterEach, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { createOpsDb, seedClass, asActor, issueTestCode, testVerifier, OPS_MIGRATIONS, ADMIN, STUDENT_PROFILE, OTHER_PROFILE } from './helpers/ops-db.js';

// Two-week session pilot: student check-in/checkout taps, admin intervention queue, aggregate
// metrics. Executable against the full migration chain (the local migration dry-run).
const MIGRATION = '20261116000000_session_pilot.sql';

// Wed 2099-11-18 16:00–17:30 KST.
const START = '2099-11-18T07:00:00Z';
const END = '2099-11-18T08:30:00Z';
const ARRIVE = '2099-11-18T06:55:00Z';
const DURING = '2099-11-18T07:10:00Z';
const LATER = '2099-11-18T08:20:00Z';
const DAY = '2099-11-18';

let db;
afterEach(async () => { if (db) await db.close(); db = null; });

const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
const asStudent = async (fn, uid = STUDENT_PROFILE) => {
  await asActor(db, { uid, admin: false });
  try { return await fn(); } finally { await asActor(db); }
};

async function boot() {
  db = await createOpsDb(OPS_MIGRATIONS.includes(MIGRATION) ? OPS_MIGRATIONS : [...OPS_MIGRATIONS, MIGRATION]);
  await asActor(db);
}

async function addStudent(name, profile, startsAt = START, endsAt = END) {
  const s = await seedClass(db, { name });
  const session = (await one(`select public.admin_create_class_session($1, $2, $3, 8) as id`, [s.group, startsAt, endsAt])).id;
  const attendance = (await one(`select id from public.attendance_records where class_session_id=$1`, [session])).id;
  if (profile) await db.query(`update public.students set account_profile_id=$1 where id=$2`, [profile, s.student]);
  return { ...s, session, attendance };
}

describe('session pilot feature setting', () => {
  it('applies as the migration role (no auth user) and records the seed as a system write', async () => {
    db = await createOpsDb(OPS_MIGRATIONS.slice(0, OPS_MIGRATIONS.indexOf(MIGRATION)));
    await asActor(db, { uid: null, admin: false });
    await db.exec(await readFile(new URL(`../supabase/migrations/${MIGRATION}`, import.meta.url), 'utf8'));
    const seed = await one(`select actor_id, actor_kind from public.operations_audit where entity='session_pilot_settings'`);
    expect(seed).toEqual({ actor_id: null, actor_kind: 'system' });
    expect((await one(`select enabled from public.session_pilot_settings`)).enabled).toBe(false);
  }, 60_000);

  it('defaults to OFF and only an authorized admin can toggle it, with an audit trail', async () => {
    await boot();
    expect((await one(`select public.admin_session_pilot_setting() as v`)).v).toMatchObject({ enabled: false, revision: 1 });
    await asActor(db, { uid: STUDENT_PROFILE, admin: false });
    await expect(db.query(`select public.admin_set_session_pilot_enabled(true, 1)`)).rejects.toThrow(/admin required/);
    await asActor(db, { uid: null, admin: true });
    await expect(db.query(`select public.admin_set_session_pilot_enabled(true, 1)`)).rejects.toThrow(/admin required/);
    await asActor(db);
    const on = (await one(`select public.admin_set_session_pilot_enabled(true, 1) as v`)).v;
    expect(on).toMatchObject({ enabled: true, revision: 2 });
    // Stale compare-and-set is a conflict, never a silent overwrite.
    await expect(db.query(`select public.admin_set_session_pilot_enabled(false, 1)`)).rejects.toThrow(/setting changed/);
    const audit = await all(`select action, actor_id, actor_kind, after_data->>'enabled' as enabled from public.operations_audit where entity='session_pilot_settings' order by id`);
    expect(audit.at(-1)).toMatchObject({ action: 'UPDATE', actor_id: ADMIN, actor_kind: 'admin', enabled: 'true' });
    await expect(db.query(`delete from public.session_pilot_settings`)).rejects.toThrow(/server functions/);
  }, 60_000);
});

const enable = async () => {
  const rev = (await one(`select public.admin_session_pilot_setting() as v`)).v.revision;
  await db.query(`select public.admin_set_session_pilot_enabled(true, $1)`, [rev]);
};
const publishPlan = async (s, items = [{ item_type: 'homework', title: '숙제 p.30' }, { item_type: 'mathflat', title: '매쓰플랫 20문항' }], day = DAY) => {
  const plan = (await one(`select public.admin_save_learning_plan_draft($1, $2::date, $3, $4::jsonb) as id`, [s.student, day, s.session ?? null, JSON.stringify(items)])).id;
  const rev = (await one(`select source_revision from public.daily_learning_plans where id=$1`, [plan])).source_revision;
  await db.query(`select public.admin_publish_learning_plan($1, $2)`, [plan, rev]);
  return { plan, rev };
};
const todayAt = (at = DURING, uid = STUDENT_PROFILE) => asStudent(async () => (await one(`select private.student_session_pilot_today_at($1::timestamptz) as v`, [at])).v, uid);
const CHECKIN = { homework: 'partial', focus: 'stuck_problem', caution: 'first_line', response: 'confirm', refs: ' 3, 7-2 ' };
const checkinAt = (request, { homework, focus, caution, revision = 1, response, refs = null, duration = 42 } = CHECKIN, at = DURING, uid = STUDENT_PROFILE) => asStudent(async () => (await one(
  `select private.session_pilot_checkin_at($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz) as v`,
  [request, homework, focus, caution, revision, response, refs, duration, at],
)).v, uid);
const REQ = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444'];

describe('student session check-in', () => {
  it('is invisible and rejected while the pilot is OFF', async () => {
    await boot();
    const s = await addStudent('가나다', STUDENT_PROFILE);
    await publishPlan(s);
    expect(await todayAt()).toEqual({ enabled: false });
    await expect(checkinAt(REQ[0], { ...CHECKIN })).rejects.toThrow(/session pilot disabled/);
    expect((await one(`select count(*)::int as n from public.session_checkins`)).n).toBe(0);
  }, 60_000);

  it('records one immutable, audited check-in per student and KST lesson date, retry-safe', async () => {
    await boot();
    await enable();
    const s = await addStudent('가나다', STUDENT_PROFILE);
    const { plan, rev } = await publishPlan(s);
    expect(await todayAt()).toMatchObject({ enabled: true, status: 'ready', lesson_date: DAY, plan: { state: 'ready', revision: rev }, checkin: null, checkout: null });
    const first = await checkinAt(REQ[0], { ...CHECKIN, revision: rev });
    expect(first).toMatchObject({ result: 'submitted', lesson_date: DAY });
    // Network retry with the same request id, and a second device tap with a new id, both converge.
    expect(await checkinAt(REQ[0], { ...CHECKIN, revision: rev })).toMatchObject({ result: 'already_submitted', checkin_id: first.checkin_id });
    expect(await checkinAt(REQ[1], { ...CHECKIN, homework: 'complete' })).toMatchObject({ result: 'already_submitted', checkin_id: first.checkin_id });
    const rows = await all(`select student_id, plan_id, plan_revision, homework_status, first_focus, caution, plan_response, problem_refs, client_reported_duration_seconds from public.session_checkins`);
    expect(rows).toEqual([{ student_id: s.student, plan_id: plan, plan_revision: rev, homework_status: 'partial', first_focus: 'stuck_problem', caution: 'first_line', plan_response: 'confirm', problem_refs: '3, 7-2', client_reported_duration_seconds: 42 }]);
    const audit = await all(`select action, actor_id, actor_kind from public.operations_audit where entity='session_checkins'`);
    expect(audit).toEqual([{ action: 'INSERT', actor_id: STUDENT_PROFILE, actor_kind: 'student' }]);
    expect((await todayAt()).checkin).toMatchObject({ id: first.checkin_id, homework_status: 'partial', first_focus: 'stuck_problem' });
    await expect(db.query(`update public.session_checkins set homework_status='complete'`)).rejects.toThrow(/server functions/);
    await expect(db.query(`delete from public.session_checkins`)).rejects.toThrow(/server functions/);
  }, 60_000);

  it('uses the Asia/Seoul calendar date across the UTC midnight boundary', async () => {
    await boot();
    await enable();
    await addStudent('가나다', STUDENT_PROFILE);
    // 2099-11-18 23:59 KST → still the 18th; 2099-11-19 00:30 KST → the 19th, a new lesson day.
    expect((await checkinAt(REQ[0], { ...CHECKIN, response: null }, '2099-11-18T14:59:00Z')).lesson_date).toBe('2099-11-18');
    const next = await checkinAt(REQ[1], { ...CHECKIN, response: null }, '2099-11-18T15:30:00Z');
    expect(next).toMatchObject({ result: 'submitted', lesson_date: '2099-11-19' });
    expect((await one(`select count(*)::int as n from public.session_checkins`)).n).toBe(2);
  }, 60_000);

  it('validates every tap server-side and requires a confirm/request_change on the current published revision', async () => {
    await boot();
    await enable();
    const s = await addStudent('가나다', STUDENT_PROFILE);
    await expect(checkinAt(REQ[0], { ...CHECKIN })).rejects.toThrow(/no published plan/);
    const { rev: first } = await publishPlan(s);
    for (const bad of [{ homework: 'done' }, { focus: 'other' }, { caution: null }, { response: null }, { response: 'maybe' }, { refs: 'x'.repeat(61) }, { refs: '3;drop' }, { duration: -1 }]) {
      await expect(checkinAt(REQ[0], { ...CHECKIN, revision: first, ...bad })).rejects.toThrow(/invalid|required|plan response/);
    }
    // The owner republished after the tablet rendered the first revision: conflict, not a silent confirm.
    const { rev: second } = await publishPlan(s, [{ item_type: 'note', title: '수정본' }]);
    expect(second).toBeGreaterThan(first);
    await expect(checkinAt(REQ[0], { ...CHECKIN, revision: first })).rejects.toThrow(/plan revision changed/);
    expect(await checkinAt(REQ[0], { ...CHECKIN, revision: second, response: 'request_change' })).toMatchObject({ result: 'submitted' });
    expect((await one(`select count(*)::int as n from public.session_checkins`)).n).toBe(1);
  }, 60_000);

  it('identifies the student only by auth UUID → account_profile_id, never by name', async () => {
    await boot();
    await enable();
    const linked = await addStudent('동명이인', STUDENT_PROFILE);
    const namesake = await addStudent('동명이인', null);
    const { rev } = await publishPlan(linked);
    const r = await checkinAt(REQ[0], { ...CHECKIN, revision: rev });
    expect((await one(`select student_id from public.session_checkins where id=$1`, [r.checkin_id])).student_id).toBe(linked.student);
    expect((await one(`select count(*)::int as n from public.session_checkins where student_id=$1`, [namesake.student])).n).toBe(0);
    // An authenticated user without a linked student record gets nothing and can write nothing.
    expect(await todayAt(DURING, OTHER_PROFILE)).toEqual({ enabled: true, status: 'unlinked' });
    await expect(checkinAt(REQ[1], CHECKIN, DURING, OTHER_PROFILE)).rejects.toThrow(/student account required/);
    // A suspended / PIN-reset account is not a student session either.
    await db.query(`update public.profiles set must_change_pin=true where id=$1`, [STUDENT_PROFILE]);
    await expect(checkinAt(REQ[2], CHECKIN)).rejects.toThrow(/student account required/);
  }, 60_000);

  it('links the check-in to the student’s own attendance row of that lesson day when present', async () => {
    await boot();
    await enable();
    const s = await addStudent('가나다', STUDENT_PROFILE);
    const kioskToken = (await one(`select public.admin_register_kiosk_device('입구') as t`)).t;
    const code = await issueTestCode(db, s.student);
    await one(`select private.kiosk_attendance_at($1, 'check_in', $2, $3::timestamptz, '198.51.100.7') as r`, [kioskToken, await testVerifier(code), ARRIVE]);
    const { rev } = await publishPlan(s);
    const r = await checkinAt(REQ[0], { ...CHECKIN, revision: rev });
    expect((await one(`select attendance_id from public.session_checkins where id=$1`, [r.checkin_id])).attendance_id).toBe(s.attendance);
  }, 60_000);
});

const checkoutAt = (request, { goal = 'partial', redo = 'needs_help', refs = '12, 15' } = {}, at = LATER, uid = STUDENT_PROFILE) => asStudent(async () => (await one(
  `select private.session_pilot_checkout_at($1, $2, $3, $4, $5::timestamptz) as v`, [request, goal, redo, refs, at],
)).v, uid);

describe('duplicate backstops (single PGlite connection — see docs: 동시 요청 검증의 한계)', () => {
  // PGlite has one connection, so two truly concurrent transactions cannot be raced here. These tests
  // pin the database-level backstops a lost race would hit: even a write that skipped the per-student
  // row lock and the already_submitted lookup cannot create a second same-day row.
  const raw = async (sql, params) => {
    await db.query(`select set_config('sequence.session_pilot_write', 'student', false)`);
    try { return await db.query(sql, params); } finally { await db.query(`select set_config('sequence.session_pilot_write', '', false)`); }
  };
  it('rejects a second same-day check-in or checkout row for the same student at the constraint level', async () => {
    await boot();
    await enable();
    const s = await addStudent('가나다', STUDENT_PROFILE);
    const c = await checkinAt(REQ[0], { ...CHECKIN, response: null });
    await expect(raw(`insert into public.session_checkins (request_id, student_id, lesson_date, homework_status, first_focus, caution, submitted_by)
      values ($1, $2, $3::date, 'complete', 'concept', 'redo', $4)`, [REQ[1], s.student, DAY, STUDENT_PROFILE])).rejects.toThrow(/duplicate key|unique/);
    await checkoutAt(REQ[2]);
    await expect(raw(`insert into public.session_checkouts (request_id, checkin_id, student_id, lesson_date, goal_status, redo_result, submitted_by)
      values ($1, $2, $3, $4::date, 'complete', 'none', $5)`, [REQ[3], c.checkin_id, s.student, DAY, STUDENT_PROFILE])).rejects.toThrow(/duplicate key|unique/);
    expect((await one(`select count(*)::int as n from public.session_checkins`)).n).toBe(1);
    expect((await one(`select count(*)::int as n from public.session_checkouts`)).n).toBe(1);
  }, 60_000);
});

describe('student session checkout', () => {
  it('requires the same-day check-in, then records one immutable, audited checkout retry-safely', async () => {
    await boot();
    await enable();
    const s = await addStudent('가나다', STUDENT_PROFILE);
    await expect(checkoutAt(REQ[2])).rejects.toThrow(/check-in required/);
    const { rev } = await publishPlan(s);
    const checkin = await checkinAt(REQ[0], { ...CHECKIN, revision: rev });
    const first = await checkoutAt(REQ[2]);
    expect(first).toMatchObject({ result: 'submitted', lesson_date: DAY });
    expect(await checkoutAt(REQ[2])).toMatchObject({ result: 'already_submitted', checkout_id: first.checkout_id });
    expect(await checkoutAt(REQ[3], { goal: 'complete' })).toMatchObject({ result: 'already_submitted', checkout_id: first.checkout_id });
    const rows = await all(`select checkin_id, student_id, goal_status, redo_result, next_problem_refs from public.session_checkouts`);
    expect(rows).toEqual([{ checkin_id: checkin.checkin_id, student_id: s.student, goal_status: 'partial', redo_result: 'needs_help', next_problem_refs: '12, 15' }]);
    expect(await all(`select actor_id, actor_kind from public.operations_audit where entity='session_checkouts'`)).toEqual([{ actor_id: STUDENT_PROFILE, actor_kind: 'student' }]);
    expect((await todayAt(LATER)).checkout).toMatchObject({ id: first.checkout_id, goal_status: 'partial', redo_result: 'needs_help', next_problem_refs: '12, 15' });
    await expect(db.query(`update public.session_checkouts set goal_status='complete'`)).rejects.toThrow(/server functions/);
  }, 60_000);

  it('validates checkout taps and is rejected when the pilot is switched OFF mid-day', async () => {
    await boot();
    await enable();
    await addStudent('가나다', STUDENT_PROFILE);
    await checkinAt(REQ[0], { ...CHECKIN, response: null });
    for (const bad of [{ goal: 'done' }, { goal: null }, { redo: 'maybe' }, { refs: '<script>' }]) {
      await expect(checkoutAt(REQ[2], bad)).rejects.toThrow(/invalid/);
    }
    expect(await checkoutAt(REQ[2], { goal: 'incomplete', redo: 'none', refs: '' })).toMatchObject({ result: 'submitted' });
    expect((await one(`select next_problem_refs from public.session_checkouts`)).next_problem_refs).toBeNull();
    const rev = (await one(`select public.admin_session_pilot_setting() as v`)).v.revision;
    await db.query(`select public.admin_set_session_pilot_enabled(false, $1)`, [rev]);
    await expect(checkoutAt(REQ[3])).rejects.toThrow(/session pilot disabled/);
  }, 60_000);
});

let profileSeq = 0;
async function addLinkedStudent(name) {
  const profile = `00000000-0000-0000-0000-0000000001${String(++profileSeq).padStart(2, '0')}`;
  await db.query(`insert into public.profiles (id, name) values ($1, $2)`, [profile, name + '계정']);
  await db.query(`insert into public.user_roles (user_id, role) values ($1, 'student')`, [profile]);
  const s = await addStudent(name, profile);
  return { ...s, profile };
}
const queue = async (day = DAY) => (await one(`select public.admin_session_pilot_queue($1::date) as v`, [day])).v;
const intervene = (request, checkin, patch = {}) => one(
  `select public.admin_record_session_intervention($1, $2, $3, $4, $5, $6, $7, $8) as v`,
  [request, checkin, patch.progress ?? '연립방정식 p.31까지', patch.blocked ?? 'condition', patch.note ?? '조건 표시 누락',
   patch.redo ?? 'needs_help', patch.next ?? '7번 조건 표시부터', patch.homework ?? 'p.32 1~5번'],
).then((r) => r.v);

describe('admin intervention queue', () => {
  it('is admin-only and empty while the pilot is OFF', async () => {
    await boot();
    expect(await queue()).toEqual({ enabled: false, lesson_date: DAY, items: [] });
    await asActor(db, { uid: STUDENT_PROFILE, admin: false });
    await expect(db.query(`select public.admin_session_pilot_queue($1::date)`, [DAY])).rejects.toThrow(/admin required/);
  }, 60_000);

  it('orders not_done/concept > stuck_problem > previous_errors > can_start with homework, first task and details', async () => {
    await boot();
    await enable();
    const cases = [
      ['바로시작', { homework: 'complete', focus: 'new_progress' }],
      ['오답', { homework: 'complete', focus: 'previous_errors' }],
      ['막힘', { homework: 'partial', focus: 'stuck_problem', refs: '7' }],
      ['개념', { homework: 'complete', focus: 'concept' }],
      ['숙제안함', { homework: 'not_done', focus: 'new_progress' }],
    ];
    const ids = {};
    for (const [name, taps] of cases) {
      const s = await addLinkedStudent(name);
      const { rev } = await publishPlan(s, [{ item_type: 'redo', title: `${name} 재풀이` }, { item_type: 'mathflat', title: '매쓰플랫' }]);
      ids[name] = (await checkinAt(crypto.randomUUID(), { ...CHECKIN, ...taps, revision: rev }, DURING, s.profile)).checkin_id;
    }
    const view = await queue();
    expect(view.enabled).toBe(true);
    expect(view.items.map((i) => [i.student_name, i.priority, i.priority_rank])).toEqual([
      ['개념', 'urgent', 1], ['숙제안함', 'urgent', 1], ['막힘', 'stuck_problem', 2], ['오답', 'previous_errors', 3], ['바로시작', 'can_start', 4],
    ]);
    const stuck = view.items[2];
    expect(stuck).toMatchObject({ checkin_id: ids['막힘'], homework_status: 'partial', first_focus: 'stuck_problem', caution: 'first_line', plan_response: 'confirm', problem_refs: '7', first_task: '막힘 재풀이', state: 'waiting', intervention: null, checkout: null });
    // Retry-safe intervention; later corrections are appended, never overwritten.
    const req = crypto.randomUUID();
    const first = await intervene(req, ids['막힘']);
    expect(first.result).toBe('recorded');
    expect((await intervene(req, ids['막힘'])).result).toBe('already_recorded');
    await expect(intervene(req, ids['오답'])).rejects.toThrow(/request id already used/);
    await intervene(crypto.randomUUID(), ids['막힘'], { blocked: 'concept', note: '분배법칙', redo: 'success' });
    expect((await one(`select count(*)::int as n from public.session_interventions where checkin_id=$1`, [ids['막힘']])).n).toBe(2);
    const after = await queue();
    // Handled students move below the ones still waiting for a first intervention.
    expect(after.items.map((i) => i.student_name)).toEqual(['개념', '숙제안함', '오답', '바로시작', '막힘']);
    expect(after.items.at(-1)).toMatchObject({ state: 'in_progress', intervention: { blocked_type: 'concept', blocked_note: '분배법칙', redo_result: 'success', next_first_action: '7번 조건 표시부터', confirmed_homework: 'p.32 1~5번', actual_progress: '연립방정식 p.31까지' } });
    const audit = await all(`select actor_id, actor_kind from public.operations_audit where entity='session_interventions'`);
    expect(audit).toHaveLength(2);
    expect(audit.every((a) => a.actor_id === ADMIN && a.actor_kind === 'admin')).toBe(true);
    await expect(db.query(`update public.session_interventions set blocked_note='x'`)).rejects.toThrow(/server functions/);
  }, 120_000);

  it('never touches the learning-plan submit → confirm → next-progress approval chain', async () => {
    await boot();
    await enable();
    const s = await addStudent('가나다', STUDENT_PROFILE);
    const { plan, rev } = await publishPlan(s, [{ item_type: 'homework', title: '숙제' }, { item_type: 'auto_progress', title: '새 진도' }]);
    const before = await all(`select id, student_status, teacher_status, confirmed_by from public.daily_learning_plan_items where plan_id=$1 order by sort_order`, [plan]);
    const c = await checkinAt(REQ[0], { ...CHECKIN, homework: 'complete', revision: rev });
    await intervene(REQ[1], c.checkin_id, { homework: '숙제 확인 완료', next: '새 진도 시작' });
    await checkoutAt(REQ[2], { goal: 'complete', redo: 'success' });
    expect(await all(`select id, student_status, teacher_status, confirmed_by from public.daily_learning_plan_items where plan_id=$1 order by sort_order`, [plan])).toEqual(before);
    expect((await one(`select new_progress_approved_at from public.daily_learning_plans where id=$1`, [plan])).new_progress_approved_at).toBeNull();
    expect((await one(`select count(*)::int as n from public.operations_audit where entity in ('daily_learning_plans', 'daily_learning_plan_items', 'new_progress_override') and actor_kind='student'`)).n).toBe(0);
  }, 60_000);

  it('rejects interventions from non-admins, for unknown check-ins, invalid fields, or while OFF', async () => {
    await boot();
    await enable();
    await addStudent('가나다', STUDENT_PROFILE);
    const c = await checkinAt(REQ[0], { ...CHECKIN, response: null });
    await asActor(db, { uid: STUDENT_PROFILE, admin: false });
    await expect(intervene(REQ[1], c.checkin_id)).rejects.toThrow(/admin required/);
    await asActor(db);
    await expect(intervene(REQ[1], REQ[3])).rejects.toThrow(/check-in not found/);
    for (const bad of [{ blocked: 'other' }, { redo: 'maybe' }, { progress: 'x'.repeat(201) }, { next: 'x'.repeat(201) }, { homework: 'x'.repeat(301) }, { note: 'x'.repeat(301) }]) {
      await expect(intervene(REQ[1], c.checkin_id, bad)).rejects.toThrow(/invalid/);
    }
    const rev = (await one(`select public.admin_session_pilot_setting() as v`)).v.revision;
    await db.query(`select public.admin_set_session_pilot_enabled(false, $1)`, [rev]);
    await expect(intervene(REQ[1], c.checkin_id)).rejects.toThrow(/session pilot disabled/);
  }, 60_000);
});

describe('pilot metrics', () => {
  const interveneAt = (request, checkin, at) => one(
    `select private.session_intervention_at($1, $2, '진도', 'none', '', 'not_checked', '', '', $3::timestamptz) as v`, [request, checkin, at],
  ).then((r) => r.v);

  it('returns aggregate-only numbers: duration, missing rate, change-request rate, first-intervention time, checkout completion', async () => {
    await boot();
    await enable();
    const kioskToken = (await one(`select public.admin_register_kiosk_device('입구') as t`)).t;
    const arrive = async (s) => one(`select private.kiosk_attendance_at($1, 'check_in', $2, $3::timestamptz, '198.51.100.7') as r`, [kioskToken, await testVerifier(await issueTestCode(db, s.student)), ARRIVE]);
    const a = await addLinkedStudent('에이');
    const b = await addLinkedStudent('비이');
    const c = await addLinkedStudent('씨이');
    const unlinked = await addStudent('계정없음', null);
    for (const s of [a, b, c, unlinked]) await arrive(s);
    const { rev: ra } = await publishPlan(a);
    const { rev: rb } = await publishPlan(b);
    const ca = await checkinAt(REQ[0], { ...CHECKIN, revision: ra, duration: 30 }, DURING, a.profile);
    const cb = await checkinAt(REQ[1], { ...CHECKIN, revision: rb, response: 'request_change', duration: 90 }, DURING, b.profile);
    await interveneAt(crypto.randomUUID(), ca.checkin_id, '2099-11-18T07:25:00Z');
    await interveneAt(crypto.randomUUID(), ca.checkin_id, '2099-11-18T07:40:00Z');
    await interveneAt(crypto.randomUUID(), cb.checkin_id, '2099-11-18T07:15:00Z');
    await checkoutAt(REQ[2], {}, LATER, a.profile);

    const m = (await one(`select public.admin_session_pilot_metrics($1::date, $2::date) as v`, ['2099-11-05', '2099-11-18'])).v;
    expect(m).toEqual({
      enabled: true, from: '2099-11-05', to: '2099-11-18', lesson_days: 1,
      checkins: 2, eligible_attendance: 3, missing_checkin_rate: 0.333,
      change_request_rate: 0.5,
      client_reported_checkin_seconds: { median: 60, average: 60 },
      first_intervention_minutes: { median: 10, average: 10 },
      checkout_completion_rate: 0.5,
    });
    const json = JSON.stringify(m);
    for (const secret of [a.student, b.student, ca.checkin_id, '에이', '비이', '3, 7-2', STUDENT_PROFILE]) expect(json).not.toContain(secret);
  }, 120_000);

  it('names the tablet-supplied duration as client-reported, non-authoritative telemetry everywhere', async () => {
    await boot();
    const cols = (await all(`select column_name from information_schema.columns where table_schema='public' and table_name='session_checkins'`)).map((r) => r.column_name);
    expect(cols).toContain('client_reported_duration_seconds');
    expect(cols).not.toContain('duration_seconds');
    const comment = (await one(`select col_description('public.session_checkins'::regclass, a.attnum) as c from pg_attribute a
      where a.attrelid='public.session_checkins'::regclass and a.attname='client_reported_duration_seconds'`)).c;
    expect(comment).toMatch(/client-reported/i);
    expect(comment).toMatch(/not authoritative/i);
    const args = (await one(`select proargnames from pg_proc where proname='student_submit_session_checkin'`)).proargnames;
    expect(args).toContain('p_client_reported_duration_seconds');
    expect(args).not.toContain('p_duration_seconds');
    const m = (await one(`select public.admin_session_pilot_metrics($1::date, $2::date) as v`, [DAY, DAY])).v;
    expect(Object.keys(m)).toContain('client_reported_checkin_seconds');
    expect(Object.keys(m).filter((k) => /duration|measured/.test(k))).toEqual([]);
  }, 60_000);

  it('counts as eligible only students that private.student_for_current_user() would resolve', async () => {
    await boot();
    await enable();
    const kioskToken = (await one(`select public.admin_register_kiosk_device('입구') as t`)).t;
    const arrive = async (s, at = ARRIVE) => one(`select private.kiosk_attendance_at($1, 'check_in', $2, $3::timestamptz, '198.51.100.7') as r`, [kioskToken, await testVerifier(await issueTestCode(db, s.student)), at]);
    const ok = await addLinkedStudent('정상');
    const suspended = await addLinkedStudent('정지');
    const pinReset = await addLinkedStudent('핀초기화');
    const wrongRole = await addLinkedStudent('역할오류');
    const paused = await addLinkedStudent('휴원');
    const withdrawn = await addLinkedStudent('퇴원');
    const unlinked = await addStudent('계정없음', null, '2099-11-18T10:00:00Z', '2099-11-18T11:30:00Z');
    for (const s of [ok, suspended, pinReset, wrongRole, paused, withdrawn]) await arrive(s);
    await arrive(unlinked, '2099-11-18T09:55:00Z');
    await db.query(`update public.profiles set suspended_at = now() where id=$1`, [suspended.profile]);
    await db.query(`update public.profiles set must_change_pin = true where id=$1`, [pinReset.profile]);
    await db.query(`update public.user_roles set role = 'parent' where user_id=$1`, [wrongRole.profile]);
    await db.query(`update public.students set status = 'paused' where id=$1`, [paused.student]);
    await db.query(`update public.students set status = 'withdrawn' where id=$1`, [withdrawn.student]);
    // Sanity: the student resolver rejects every ineligible account (so none of them could ever check in).
    for (const s of [suspended, pinReset, wrongRole, paused, withdrawn]) {
      expect(await asStudent(async () => (await one(`select private.student_for_current_user() as v`)).v, s.profile)).toBeNull();
    }
    expect(await asStudent(async () => (await one(`select private.student_for_current_user() as v`)).v, ok.profile)).toBe(ok.student);

    const m = (await one(`select public.admin_session_pilot_metrics($1::date, $2::date) as v`, [DAY, DAY])).v;
    expect(m).toMatchObject({ eligible_attendance: 1, missing_checkin_rate: 1 });
    await checkinAt(REQ[0], { ...CHECKIN, response: null }, DURING, ok.profile);
    expect((await one(`select public.admin_session_pilot_metrics($1::date, $2::date) as v`, [DAY, DAY])).v)
      .toMatchObject({ eligible_attendance: 1, missing_checkin_rate: 0 });
  }, 120_000);

  it('is admin-only, bounded to a 31-day window, and null-safe with no data', async () => {
    await boot();
    expect((await one(`select public.admin_session_pilot_metrics($1::date, $2::date) as v`, [DAY, DAY])).v).toMatchObject({
      enabled: false, checkins: 0, eligible_attendance: 0, missing_checkin_rate: null, change_request_rate: null,
      client_reported_checkin_seconds: { median: null, average: null }, first_intervention_minutes: { median: null, average: null }, checkout_completion_rate: null,
    });
    await expect(db.query(`select public.admin_session_pilot_metrics('2099-01-01'::date, '2099-03-01'::date)`)).rejects.toThrow(/invalid metrics window/);
    await expect(db.query(`select public.admin_session_pilot_metrics('2099-01-02'::date, '2099-01-01'::date)`)).rejects.toThrow(/invalid metrics window/);
    await asActor(db, { uid: STUDENT_PROFILE, admin: false });
    await expect(db.query(`select public.admin_session_pilot_metrics($1::date, $2::date)`, [DAY, DAY])).rejects.toThrow(/admin required/);
  }, 60_000);
});

describe('session pilot privileges', () => {
  const STUDENT_RPC = ['student_session_pilot_today()', 'student_submit_session_checkin(uuid,text,text,text,integer,text,text,integer)', 'student_submit_session_checkout(uuid,text,text,text)'];
  const ADMIN_RPC = ['admin_session_pilot_setting()', 'admin_set_session_pilot_enabled(boolean,integer)', 'admin_session_pilot_queue(date)', 'admin_record_session_intervention(uuid,uuid,text,text,text,text,text,text)', 'admin_session_pilot_metrics(date,date)'];

  it('exposes only the documented RPCs to authenticated users, nothing to anon/service_role, and no direct writes', async () => {
    db = await createOpsDb(OPS_MIGRATIONS, { supabaseDefaultPrivileges: true });
    await asActor(db);
    for (const sig of [...STUDENT_RPC, ...ADMIN_RPC]) {
      const p = await one(`select has_function_privilege('anon', $1, 'execute') a, has_function_privilege('authenticated', $1, 'execute') u, has_function_privilege('service_role', $1, 'execute') s, p.prosecdef d, array_to_string(p.proconfig, ',') cfg from pg_proc p where p.oid = $1::regprocedure`, ['public.' + sig]);
      expect([sig, p]).toEqual([sig, { a: false, u: true, s: false, d: true, cfg: 'search_path=""' }]);
    }
    for (const table of ['session_pilot_settings', 'session_checkins', 'session_checkouts', 'session_interventions']) {
      const t = await one(`select c.relrowsecurity rls, has_table_privilege('anon', c.oid, 'select,insert,update,delete') anon,
        has_table_privilege('authenticated', c.oid, 'insert,update,delete,truncate') w, has_table_privilege('service_role', c.oid, 'insert,update,delete') s
        from pg_class c where c.oid = $1::regclass`, ['public.' + table]);
      expect([table, t]).toEqual([table, { rls: true, anon: false, w: false, s: false }]);
    }
    await enable();
    const s = await addStudent('가나다', STUDENT_PROFILE);
    const { rev } = await publishPlan(s);
    await checkinAt(REQ[0], { ...CHECKIN, revision: rev });
    await db.exec(`set role authenticated`);
    await asActor(db, { uid: STUDENT_PROFILE, admin: false });
    // Students never read pilot tables directly (RPC only) and cannot write them.
    expect((await one(`select count(*)::int as n from public.session_checkins`)).n).toBe(0);
    await expect(db.query(`insert into public.session_checkins (request_id) values (gen_random_uuid())`)).rejects.toThrow(/permission denied/);
    await expect(db.query(`select private.session_pilot_enabled()`)).rejects.toThrow(/permission denied/);
    expect((await one(`select public.student_session_pilot_today() as v`)).v).toMatchObject({ enabled: true, status: 'ready' });
    await asActor(db);
    expect((await one(`select count(*)::int as n from public.session_checkins`)).n).toBe(1);
    await db.exec(`reset role`);
  }, 120_000);
});
