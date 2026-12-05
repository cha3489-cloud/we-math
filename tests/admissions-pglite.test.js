import { afterEach, describe, expect, it } from 'vitest';
import { createOpsDb, asActor, OPS_MIGRATIONS, ADMIN, STUDENT_PROFILE } from './helpers/ops-db.js';

// Phase 1 admissions: admin-only ledger + state machine, 1st/2nd schedule choices with
// server-calculated remaining seats, immutable audit, atomic enrollment conversion, and the
// service-only idempotent recorder used by the public consultation-intake Edge Function.
const MIGRATION = '20261205000000_admissions_enrollment.sql';

let db;
afterEach(async () => { if (db) await db.close(); db = null; });

const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function boot() {
  db = await createOpsDb(OPS_MIGRATIONS.includes(MIGRATION) ? OPS_MIGRATIONS : [...OPS_MIGRATIONS, MIGRATION]);
  await asActor(db);
}

const createInquiry = async (n = 1, { name = '신입생', phone = '010-1234-5678', guardian = '어머니', grade = '중2' } = {}) =>
  (await one(`select public.admin_create_admission_inquiry($1, $2, $3, $4, $5, '') as id`, [uuid(n), name, grade, guardian, phone])).id;
const inquiry = (id) => one(`select * from public.admission_inquiries where id=$1`, [id]);
const transition = async (id, to, consultAt = null) => {
  const { revision } = await inquiry(id);
  return (await one(`select public.admin_transition_admission($1, $2, $3, $4::timestamptz, null) as v`, [id, revision, to, consultAt])).v;
};

describe('admissions ledger permissions', () => {
  it('denies anon, students and admin-without-uid on every admin RPC and grants no direct writes', async () => {
    await boot();
    const id = await createInquiry();
    const calls = [
      [`select public.admin_create_admission_inquiry($1, '학생', '', '', '01011112222', '')`, [uuid(99)]],
      [`select public.admin_transition_admission($1, 1, 'contacted', null, null)`, [id]],
      [`select public.admin_set_admission_choices($1, 1, null, null)`, [id]],
      [`select public.admin_admissions_board()`, []],
      [`select public.admin_admission_detail($1)`, [id]],
      [`select public.admin_convert_admission($1, 1, 1, null, null)`, [id]],
    ];
    for (const actor of [{ uid: STUDENT_PROFILE, admin: false }, { uid: null, admin: false }, { uid: null, admin: true }]) {
      await asActor(db, actor);
      for (const [sql, params] of calls) await expect(db.query(sql, params)).rejects.toThrow(/admin required/);
    }
    await asActor(db);
    const privileges = await one(`select
      has_table_privilege('anon', 'public.admission_inquiries', 'select,insert,update,delete') as anon_any,
      has_table_privilege('authenticated', 'public.admission_inquiries', 'insert,update,delete,truncate') as auth_write,
      has_table_privilege('authenticated', 'public.admission_inquiries', 'select') as auth_read,
      (select relrowsecurity from pg_class where oid = 'public.admission_inquiries'::regclass) as rls`);
    expect(privileges).toEqual({ anon_any: false, auth_write: false, auth_read: true, rls: true });
    const fns = await all(`select p.proname, has_function_privilege('anon', p.oid, 'execute') as anon,
        has_function_privilege('authenticated', p.oid, 'execute') as auth, has_function_privilege('service_role', p.oid, 'execute') as svc
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like any (array['admin_%admission%', 'service_record_admission_inquiry']) order by 1`);
    expect(fns.map((f) => [f.proname, f.anon, f.auth, f.svc])).toEqual([
      ['admin_admission_detail', false, true, false],
      ['admin_admissions_board', false, true, false],
      ['admin_convert_admission', false, true, false],
      ['admin_create_admission_inquiry', false, true, false],
      ['admin_set_admission_choices', false, true, false],
      ['admin_transition_admission', false, true, false],
      ['service_record_admission_inquiry', false, false, true],
    ]);
  }, 60_000);
});

describe('admissions state machine', () => {
  it('creates idempotently by request id, normalizes the phone and starts in new', async () => {
    await boot();
    const id = await createInquiry(1, { phone: '010-1234-5678' });
    expect(await createInquiry(1, { phone: '010-1234-5678' })).toBe(id);
    expect((await one(`select count(*)::int n from public.admission_inquiries`)).n).toBe(1);
    expect(await inquiry(id)).toMatchObject({ state: 'new', revision: 1, guardian_phone: '01012345678', source: 'manual', created_by: ADMIN });
    await expect(createInquiry(2, { name: '   ' })).rejects.toThrow(/invalid admission inquiry/);
    await expect(createInquiry(3, { phone: '12-34' })).rejects.toThrow(/invalid admission inquiry/);
  }, 60_000);

  it('follows only the allowed transitions with compare-and-set revisions', async () => {
    await boot();
    const id = await createInquiry();
    await expect(transition(id, 'consulted')).rejects.toThrow(/invalid admission transition/);
    await expect(transition(id, 'enrolled')).rejects.toThrow(/invalid admission transition/);
    expect(await transition(id, 'contacted')).toMatchObject({ state: 'contacted', revision: 2 });
    await expect(transition(id, 'consult_scheduled')).rejects.toThrow(/consult time required/);
    expect(await transition(id, 'consult_scheduled', '2026-12-10T07:00:00Z')).toMatchObject({ state: 'consult_scheduled', revision: 3 });
    // A stale revision is a conflict, never a silent overwrite.
    await expect(db.query(`select public.admin_transition_admission($1, 2, 'consulted', null, null)`, [id])).rejects.toThrow(/admission state changed/);
    expect(await transition(id, 'consulted')).toMatchObject({ state: 'consulted' });
    expect(await transition(id, 'decision_pending')).toMatchObject({ state: 'decision_pending' });
    expect(await transition(id, 'closed')).toMatchObject({ state: 'closed' });
    expect(await transition(id, 'contacted')).toMatchObject({ state: 'contacted' });
    expect((await inquiry(id)).consult_at).toBeNull();
  }, 60_000);

  it('writes an immutable, phone-redacted audit trail for every change', async () => {
    await boot();
    const id = await createInquiry();
    await transition(id, 'contacted');
    const audit = await all(`select id, action, actor_id, actor_kind, before_data->>'state' as before, after_data->>'state' as after, after_data ? 'guardian_phone' as has_phone
      from public.operations_audit where entity='admission_inquiries' and entity_id=$1 order by id`, [id]);
    expect(audit.map((a) => [a.action, a.before, a.after, a.actor_id, a.actor_kind, a.has_phone])).toEqual([
      ['INSERT', null, 'new', ADMIN, 'admin', false],
      ['UPDATE', 'new', 'contacted', ADMIN, 'admin', false],
    ]);
    await expect(db.query(`update public.operations_audit set after_data = '{}' where id=$1`, [audit[0].id])).rejects.toThrow(/immutable/);
    await expect(db.query(`delete from public.operations_audit where id=$1`, [audit[0].id])).rejects.toThrow(/immutable/);
  }, 60_000);
});

describe('service consultation recorder', () => {
  const record = (submission, name = '홍길동', phone = '01012345678') => one(
    `select public.service_record_admission_inquiry($1, $2, '중학교 2학년', $3, $4::jsonb) as r`,
    [submission, name, phone, JSON.stringify({ learningType: '대형학원', difficulties: ['개념 이해'] })],
  );

  it('records each validated web submission once and attributes it to the service actor', async () => {
    await boot();
    await asActor(db, { uid: null, admin: false });
    await db.exec(`set role service_role`);
    expect((await record(uuid(7))).r).toBe('recorded');
    expect((await record(uuid(7))).r).toBe('duplicate');
    await db.exec(`reset role`);
    const rows = await all(`select state, source, source_key, guardian_phone, created_by, intake->>'learningType' as lt from public.admission_inquiries`);
    expect(rows).toEqual([{ state: 'new', source: 'web_form', source_key: uuid(7), guardian_phone: '01012345678', created_by: null, lt: '대형학원' }]);
    const audit = await one(`select actor_id, actor_kind from public.operations_audit where entity='admission_inquiries'`);
    expect(audit).toEqual({ actor_id: null, actor_kind: 'service' });
    await asActor(db);
  }, 60_000);

  it('rejects malformed recorder input instead of storing it', async () => {
    await boot();
    await expect(record(uuid(8), '', '01012345678')).rejects.toThrow(/invalid admission inquiry/);
    await expect(record(uuid(9), '학생', 'abc')).rejects.toThrow(/invalid admission inquiry/);
    expect((await one(`select count(*)::int n from public.admission_inquiries`)).n).toBe(0);
  }, 60_000);
});

// ── schedule choices, seats and conversion ──────────────────────────────────
let groupCounter = 0;
async function slot({ capacity = 2, weekday = 3, time = '16:00', enrolled = 0 } = {}) {
  groupCounter += 1;
  const course = (await one(`insert into public.courses (name) values ($1) returning id`, ['과정' + groupCounter])).id;
  const group = (await one(`insert into public.class_groups (course_id, name) values ($1, '반') returning id`, [course])).id;
  const schedule = (await one(`select public.admin_create_class_schedule($1, $2, $3, 90, $4, 10, 15, '2026-01-01', null) as id`, [group, weekday, time, capacity])).id;
  for (let i = 0; i < enrolled; i += 1) await enrollExisting(group, course);
  return { course, group, schedule };
}
async function enrollExisting(group, course, name = '재원생') {
  const student = (await one(`select public.admin_create_student($1, '중2', '', 'active', false, '', '', null, '') as id`, [name])).id;
  await db.query(`insert into public.enrollments (student_id, course_id, class_group_id) values ($1, $2, $3)`, [student, course, group]);
  return student;
}
const setChoices = async (id, first, second = null) => {
  const { revision } = await inquiry(id);
  return (await one(`select public.admin_set_admission_choices($1, $2, $3, $4) as v`, [id, revision, first, second])).v;
};
const toDecision = async (id) => {
  await transition(id, 'consult_scheduled', '2026-12-10T07:00:00Z');
  await transition(id, 'consulted');
  await transition(id, 'decision_pending');
};
const convert = async (id, priority = 1, existing = null) => {
  const { revision } = await inquiry(id);
  return (await one(`select public.admin_convert_admission($1, $2, $3, $4, '2026-12-14') as v`, [id, revision, priority, existing])).v;
};
const counts = async () => one(`select (select count(*)::int from public.students) s, (select count(*)::int from public.guardians) g, (select count(*)::int from public.enrollments) e`);
const detail = async (id) => (await one(`select public.admin_admission_detail($1) as v`, [id])).v;

describe('admission schedule choices', () => {
  it('stores 1st/2nd choices with server-calculated remaining seats', async () => {
    await boot();
    const a = await slot({ capacity: 3, enrolled: 1 });
    const b = await slot({ capacity: 2, weekday: 5, time: '18:30' });
    const id = await createInquiry();
    expect(await setChoices(id, a.schedule, b.schedule)).toMatchObject({ revision: 2 });
    const d = await detail(id);
    expect(d.inquiry).toMatchObject({ id, state: 'new', first_choice_schedule_id: a.schedule, second_choice_schedule_id: b.schedule });
    expect(d.choices.map((c) => [c.priority, c.schedule_id, c.iso_weekday, c.local_start_time, c.capacity, c.enrolled, c.remaining])).toEqual([
      [1, a.schedule, 3, '16:00', 3, 1, 2],
      [2, b.schedule, 5, '18:30', 2, 0, 2],
    ]);
    expect(d.options.map((o) => o.schedule_id).sort()).toEqual([a.schedule, b.schedule].sort());
    expect(d.options.find((o) => o.schedule_id === a.schedule)).toMatchObject({ remaining: 2, course_name: expect.any(String), class_group_name: '반' });
  }, 60_000);

  it('rejects identical choices, a lone 2nd choice and unavailable schedules', async () => {
    await boot();
    const a = await slot();
    const id = await createInquiry();
    await expect(setChoices(id, a.schedule, a.schedule)).rejects.toThrow(/identical schedule choices/);
    await expect(setChoices(id, null, a.schedule)).rejects.toThrow(/second choice requires first choice/);
    await expect(setChoices(id, uuid(404))).rejects.toThrow(/schedule not available/);
    const { revision } = await one(`select revision from public.class_schedules where id=$1`, [a.schedule]);
    await db.query(`select public.admin_deactivate_class_schedule($1, $2)`, [a.schedule, revision]);
    await expect(setChoices(id, a.schedule)).rejects.toThrow(/schedule not available/);
    expect((await inquiry(id)).revision).toBe(1);
    // The table constraint backs the RPC check.
    await expect(db.query(`update public.admission_inquiries set first_choice_schedule_id=$2, second_choice_schedule_id=$2 where id=$1`, [id, a.schedule]))
      .rejects.toThrow(/check constraint|violates/);
  }, 60_000);

  it('lists same-phone students as candidates without linking them', async () => {
    await boot();
    const existing = (await one(`select public.admin_create_student('형', '고1', '', 'active', false, '어머니', '01012345678', null, '') as id`)).id;
    const id = await createInquiry(1, { phone: '010-1234-5678' });
    const d = await detail(id);
    expect(d.phone_matches).toEqual([expect.objectContaining({ student_id: existing, name: '형', status: 'active' })]);
    expect((await inquiry(id)).converted_student_id).toBeNull();
  }, 60_000);
});

describe('atomic enrollment conversion', () => {
  it('creates student, guardian and enrollment in one step and is idempotent on retry', async () => {
    await boot();
    const a = await slot({ capacity: 2 });
    const id = await createInquiry();
    await setChoices(id, a.schedule);
    await toDecision(id);
    const before = await counts();
    const result = await convert(id);
    expect(result).toMatchObject({ result: 'converted', student_id: expect.any(String), enrollment_id: expect.any(String) });
    expect(await counts()).toEqual({ s: before.s + 1, g: before.g + 1, e: before.e + 1 });
    const student = await one(`select name, grade, status, registered_on::text from public.students where id=$1`, [result.student_id]);
    expect(student).toEqual({ name: '신입생', grade: '중2', status: 'active', registered_on: '2026-12-14' });
    expect(await one(`select name, phone, is_primary from public.guardians where student_id=$1`, [result.student_id])).toEqual({ name: '어머니', phone: '01012345678', is_primary: true });
    expect(await one(`select course_id, class_group_id, status, enrolled_on::text from public.enrollments where id=$1`, [result.enrollment_id]))
      .toEqual({ course_id: a.course, class_group_id: a.group, status: 'active', enrolled_on: '2026-12-14' });
    expect(await inquiry(id)).toMatchObject({ state: 'enrolled', converted_student_id: result.student_id, converted_enrollment_id: result.enrollment_id, converted_schedule_id: a.schedule, converted_by: ADMIN });
    // A retried confirmation never creates a second student or enrollment.
    expect(await one(`select public.admin_convert_admission($1, 1, 1, null, null) as v`, [id])).toEqual({ v: { result: 'already_converted', student_id: result.student_id, enrollment_id: result.enrollment_id } });
    expect(await counts()).toEqual({ s: before.s + 1, g: before.g + 1, e: before.e + 1 });
    await expect(transition(id, 'closed')).rejects.toThrow(/invalid admission transition/);
    const registryAudit = await all(`select record_table from public.student_registry_audit where actor_id=$1 and record_id = any($2::uuid[]) order by id`, [ADMIN, [result.student_id, result.enrollment_id]]);
    expect(registryAudit.map((r) => r.record_table)).toEqual(['students', 'enrollments']);
  }, 60_000);

  it('only converts a consulted/decision-pending inquiry with the requested choice', async () => {
    await boot();
    const a = await slot();
    const b = await slot({ weekday: 4 });
    const id = await createInquiry();
    await setChoices(id, a.schedule);
    await expect(convert(id)).rejects.toThrow(/admission not ready for enrollment/);
    await toDecision(id);
    await expect(convert(id, 2)).rejects.toThrow(/schedule choice required/);
    await setChoices(id, a.schedule, b.schedule);
    const result = await convert(id, 2);
    expect(await one(`select class_group_id from public.enrollments where id=$1`, [result.enrollment_id])).toEqual({ class_group_id: b.group });
  }, 60_000);

  it('enforces the capacity boundary and leaves no partial rows when full', async () => {
    await boot();
    const a = await slot({ capacity: 2, enrolled: 1 });
    const first = await createInquiry(1, { name: '첫째', phone: '01011110001' });
    const second = await createInquiry(2, { name: '둘째', phone: '01011110002' });
    for (const id of [first, second]) { await setChoices(id, a.schedule); await toDecision(id); }
    expect((await detail(second)).choices[0]).toMatchObject({ capacity: 2, enrolled: 1, remaining: 1 });
    await convert(first);
    expect((await detail(second)).choices[0]).toMatchObject({ enrolled: 2, remaining: 0 });
    const before = await counts();
    const stale = await inquiry(second);
    await expect(convert(second)).rejects.toThrow(/no seats remaining/);
    expect(await counts()).toEqual(before);
    expect(await inquiry(second)).toMatchObject({ state: 'decision_pending', revision: stale.revision, converted_student_id: null });
  }, 60_000);

  it('serializes conversions per class group and per inquiry with row locks', async () => {
    await boot();
    const def = (await one(`select pg_get_functiondef('public.admin_convert_admission(uuid,integer,integer,uuid,date)'::regprocedure) as d`)).d;
    expect(def).toMatch(/from public\.admission_inquiries[\s\S]*?for update/);
    expect(def).toMatch(/from public\.class_groups[\s\S]*?for update/);
    // Seats are counted only after the class-group lock is held.
    expect(def.search(/from public\.class_groups[\s\S]*?for update/)).toBeLessThan(def.indexOf('private.admission_seats('));
  }, 60_000);

  it('rolls back every row when any step fails mid-conversion', async () => {
    await boot();
    const a = await slot();
    const id = await createInquiry();
    await setChoices(id, a.schedule);
    await toDecision(id);
    await db.exec(`
      create function public.test_fail_enrollment() returns trigger language plpgsql as $$ begin raise exception 'simulated enrollment failure'; end $$;
      create trigger test_fail_enrollment before insert on public.enrollments for each row execute function public.test_fail_enrollment();`);
    const before = await counts();
    const auditBefore = (await one(`select count(*)::int n from public.student_registry_audit`)).n;
    await expect(convert(id)).rejects.toThrow(/simulated enrollment failure/);
    expect(await counts()).toEqual(before);
    expect((await one(`select count(*)::int n from public.student_registry_audit`)).n).toBe(auditBefore);
    expect(await inquiry(id)).toMatchObject({ state: 'decision_pending', converted_student_id: null });
  }, 60_000);

  it('never auto-merges by phone and only links an existing student explicitly', async () => {
    await boot();
    const a = await slot({ capacity: 5 });
    const sibling = (await one(`select public.admin_create_student('형', '고1', '', 'active', false, '어머니', '01012345678', null, '') as id`)).id;
    const auto = await createInquiry(1, { phone: '010-1234-5678' });
    await setChoices(auto, a.schedule); await toDecision(auto);
    const created = await convert(auto);
    expect(created.student_id).not.toBe(sibling);

    const linked = await createInquiry(2, { name: '형', phone: '010-1234-5678' });
    await setChoices(linked, a.schedule); await toDecision(linked);
    const before = await counts();
    const result = await convert(linked, 1, sibling);
    expect(result.student_id).toBe(sibling);
    expect(await counts()).toEqual({ s: before.s, g: before.g, e: before.e + 1 });

    // The same student cannot hold two active enrollments in one course.
    const again = await createInquiry(3, { name: '형', phone: '010-1234-5678' });
    await setChoices(again, a.schedule); await toDecision(again);
    await expect(convert(again, 1, sibling)).rejects.toThrow(/already actively enrolled/);
    await expect(convert(again, 1, uuid(404))).rejects.toThrow(/student not found/);
    expect(await counts()).toEqual({ s: before.s, g: before.g, e: before.e + 1 });
  }, 60_000);
});

describe('admissions board', () => {
  it('derives counts and list from the same eligible set', async () => {
    await boot();
    const ids = [];
    for (let n = 1; n <= 4; n += 1) ids.push(await createInquiry(n, { name: '학생' + n, phone: '0101111000' + n }));
    await transition(ids[1], 'contacted');
    await transition(ids[2], 'closed');
    await transition(ids[3], 'closed');
    // Closed more than 30 days ago drops out of both the counts and the list.
    await db.exec(`set session_replication_role = replica`);
    await db.query(`update public.admission_inquiries set updated_at = now() - interval '31 days' where id=$1`, [ids[3]]);
    await db.exec(`set session_replication_role = origin`);
    const board = (await one(`select public.admin_admissions_board() as v`)).v;
    expect(board.counts).toEqual({ new: 1, contacted: 1, consult_scheduled: 0, consulted: 0, decision_pending: 0, enrolled: 0, closed: 1 });
    // The default view is the open states; each filter's list is computed on the server.
    expect(board.total).toBe(2);
    expect(board.items.map((i) => i.id).sort()).toEqual(ids.slice(0, 2).sort());
    for (const [state, n] of Object.entries(board.counts)) {
      const filtered = (await one(`select public.admin_admissions_board($1, 0, 100) as v`, [state])).v;
      expect(filtered.total).toBe(n);
      expect(filtered.items.filter((i) => i.state === state)).toHaveLength(n);
    }
    expect(board.items[0]).toMatchObject({ student_name: expect.any(String), phone_last4: expect.stringMatching(/^\d{4}$/), revision: expect.any(Number) });
    expect(board.items[0]).not.toHaveProperty('guardian_phone');
    expect(board.has_more).toBe(false);
  }, 60_000);
});

// ── review fixes: idempotency conflicts, lock order, same-group choices, first class date, audit minimization ──
describe('admission idempotency conflicts', () => {
  const create = (rid, { name = '신입생', grade = '중2', guardian = '어머니', phone = '010-1234-5678', note = '' } = {}) =>
    one(`select public.admin_create_admission_inquiry($1, $2, $3, $4, $5, $6) as id`, [uuid(rid), name, grade, guardian, phone, note]);

  it('returns the same inquiry only when the normalized manual payload is identical', async () => {
    await boot();
    const { id } = await create(1, { note: '메모' });
    expect((await create(1, { name: ' 신입생 ', phone: '01012345678', note: ' 메모 ' })).id).toBe(id);
    for (const changed of [{ name: '다른학생' }, { phone: '010-1234-0000' }, { grade: '중3' }, { guardian: '아버지' }, { note: '다른 메모' }, { note: '' }]) {
      const err = await create(1, { note: '메모', ...changed }).catch((e) => e);
      expect(err.message).toMatch(/admission request conflict/);
      expect(err.code).toBe('23505');
    }
    expect((await one(`select count(*)::int n from public.admission_inquiries`)).n).toBe(1);
    // A later note edit through the state machine does not turn an identical retry into a conflict.
    const { revision } = await inquiry(id);
    await db.query(`select public.admin_transition_admission($1, $2, 'contacted', null, '상담 후 메모')`, [id, revision]);
    expect((await create(1, { note: '메모' })).id).toBe(id);
  }, 60_000);

  it('rejects a web submission id reused with a different payload or by another source', async () => {
    await boot();
    const intake = { learningType: '대형학원', difficulties: ['개념 이해'] };
    const record = (submission, { name = '홍길동', grade = '중학교 2학년', phone = '01012345678', answers = intake } = {}) => one(
      `select public.service_record_admission_inquiry($1, $2, $3, $4, $5::jsonb) as r`, [uuid(submission), name, grade, phone, JSON.stringify(answers)]);
    await db.exec(`set role service_role`);
    expect((await record(7)).r).toBe('recorded');
    expect((await record(7, { name: ' 홍길동 ', answers: { difficulties: ['개념 이해'], learningType: '대형학원' } })).r).toBe('duplicate');
    for (const changed of [{ name: '김철수' }, { grade: '중학교 3학년' }, { phone: '01099998888' }, { answers: { ...intake, message: '추가' } }]) {
      const err = await record(7, changed).catch((e) => e);
      expect(err.message).toMatch(/admission request conflict/);
      expect(err.code).toBe('23505');
    }
    await db.exec(`reset role`);
    await create(9);
    await db.exec(`set role service_role`);
    await expect(record(9, { name: '신입생', grade: '중2', phone: '01012345678' })).rejects.toThrow(/admission request conflict/);
    await db.exec(`reset role`);
    await expect(create(7, { name: '홍길동', grade: '중학교 2학년', guardian: '', phone: '01012345678' })).rejects.toThrow(/admission request conflict/);
    expect((await one(`select count(*)::int n from public.admission_inquiries`)).n).toBe(2);
  }, 60_000);
});

describe('admission conversion lock order', () => {
  it('locks the chosen schedule row before checking it, then the class group, then counts seats', async () => {
    await boot();
    const def = (await one(`select pg_get_functiondef('public.admin_convert_admission(uuid,integer,integer,uuid,date)'::regprocedure) as d`)).d;
    const at = (re) => { const m = re.exec(def); return m ? m.index : -1; };
    const inquiryLock = at(/from public\.admission_inquiries[^;]*for update/);
    const scheduleLock = at(/from public\.class_schedules[^;]*for update/);
    const groupLock = at(/from public\.class_groups[^;]*for update/);
    const availability = at(/schedule not available/);
    const seats = def.indexOf('private.admission_seats(');
    expect([inquiryLock, scheduleLock, groupLock, availability, seats].every((i) => i > 0)).toBe(true);
    expect(inquiryLock).toBeLessThan(scheduleLock);
    expect(scheduleLock).toBeLessThan(groupLock);
    expect(groupLock).toBeLessThan(availability);
    expect(availability).toBeLessThan(seats);
    // No unlocked pre-check of the schedule.
    expect(def.slice(def.indexOf('\nbegin'), scheduleLock)).not.toMatch(/admission_schedule_choosable|public\.class_groups/);
    // Schedule edits take the same schedule → class group order.
    const upd = (await one(`select pg_get_functiondef('public.admin_update_class_schedule(uuid,integer,integer,text,integer,integer,integer,integer,date,date)'::regprocedure) as d`)).d;
    expect(upd.search(/from public\.class_schedules[^;]*for update/)).toBeGreaterThan(0);
    expect(upd.search(/from public\.class_schedules[^;]*for update/)).toBeLessThan(upd.indexOf('assert_no_schedule_overlap('));
  }, 60_000);

  it('still converts and still rejects a schedule deactivated before conversion', async () => {
    await boot();
    const a = await slot();
    const id = await createInquiry();
    await setChoices(id, a.schedule);
    await toDecision(id);
    const { revision } = await one(`select revision from public.class_schedules where id=$1`, [a.schedule]);
    await db.query(`select public.admin_deactivate_class_schedule($1, $2)`, [a.schedule, revision]);
    await expect(convert(id)).rejects.toThrow(/schedule not available/);
    const b = await slot();
    await setChoices(id, b.schedule);
    expect(await convert(id)).toMatchObject({ result: 'converted' });
    // Schedule edits keep working with the new lock order.
    const s = await one(`select revision from public.class_schedules where id=$1`, [b.schedule]);
    expect((await one(`select public.admin_update_class_schedule($1, $2, 3, '17:00', 90, 4, 10, 15, '2026-01-01', null) as r`, [b.schedule, s.revision])).r).toBe(s.revision + 1);
  }, 60_000);
});

describe('admission choices are whole class groups', () => {
  it('rejects 1st and 2nd choices in the same class group, in the RPC and on the table', async () => {
    await boot();
    const a = await slot({ weekday: 3 });
    const sibling = (await one(`select public.admin_create_class_schedule($1, 5, '18:30', 90, 2, 10, 15, '2026-01-01', null) as id`, [a.group])).id;
    const id = await createInquiry();
    await expect(setChoices(id, a.schedule, sibling)).rejects.toThrow(/choices in the same class group/);
    expect((await inquiry(id)).revision).toBe(1);
    await expect(db.query(`update public.admission_inquiries set first_choice_schedule_id=$2, second_choice_schedule_id=$3 where id=$1`, [id, a.schedule, sibling]))
      .rejects.toThrow(/choices in the same class group/);
    const d = await detail(id);
    const opt = d.options.find((o) => o.schedule_id === a.schedule);
    expect(opt.group_slots.map((s) => [s.iso_weekday, s.local_start_time])).toEqual([[3, '16:00'], [5, '18:30']]);
  }, 60_000);

  it('returns the first actual class date of the whole class group on or after the enrollment date', async () => {
    await boot();
    const a = await slot({ weekday: 3, capacity: 5 });
    const convertOn = async (n, on) => {
      const id = await createInquiry(n, { phone: '0101111000' + n });
      await setChoices(id, a.schedule); await toDecision(id);
      const { revision } = await inquiry(id);
      return (await one(`select public.admin_convert_admission($1, $2, 1, null, $3::date) as v`, [id, revision, on])).v;
    };
    // 2026-12-17 is a Thursday: a Wednesday-only group first meets on 2026-12-23, never "Thursday".
    expect(await convertOn(1, '2026-12-17')).toMatchObject({ result: 'converted', first_class_on: '2026-12-23' });
    expect(await convertOn(2, '2026-12-16')).toMatchObject({ first_class_on: '2026-12-16' });
    await db.query(`select public.admin_create_class_schedule($1, 5, '18:30', 90, 5, 10, 15, '2026-01-01', null)`, [a.group]);
    expect(await convertOn(3, '2026-12-17')).toMatchObject({ first_class_on: '2026-12-18' });
  }, 60_000);
});

describe('admissions audit minimization', () => {
  it('keeps names, phones, grades, notes and intake text out of both audit tables after intake and conversion', async () => {
    await boot();
    const a = await slot({ capacity: 5 });
    const SECRET = { name: '비밀학생', guardian: '비밀보호자', phone: '010-9876-5432', grade: '비밀학년', note: '비밀메모', message: '비밀문의', webName: '웹비밀학생' };
    // Web intake (service) and manual intake (admin).
    await db.exec(`set role service_role`);
    await db.query(`select public.service_record_admission_inquiry($1, $2, $3, '01098765432', $4::jsonb)`,
      [uuid(50), SECRET.webName, SECRET.grade, JSON.stringify({ learningType: '비밀유형', message: SECRET.message, difficulties: ['비밀어려움'] })]);
    await db.exec(`reset role`);
    const id = (await one(`select public.admin_create_admission_inquiry($1, $2, $3, $4, $5, $6) as id`, [uuid(51), SECRET.name, SECRET.grade, SECRET.guardian, SECRET.phone, SECRET.note])).id;
    await setChoices(id, a.schedule);
    const { revision } = await inquiry(id);
    await db.query(`select public.admin_transition_admission($1, $2, 'consult_scheduled', '2026-12-10T07:00:00Z', '비밀상담메모')`, [id, revision]);
    await transition(id, 'consulted');
    const result = await convert(id);
    const dump = JSON.stringify(await all(`select before_data, after_data from public.operations_audit`))
      + JSON.stringify(await all(`select before_data, after_data from public.student_registry_audit`));
    for (const secret of [...Object.values(SECRET), '01098765432', '98765432', '비밀상담메모', '비밀유형', '비밀어려움']) expect(dump).not.toContain(secret);
    const personal = JSON.stringify(await all(`select before_data, after_data from public.operations_audit where entity='admission_inquiries'`))
      + JSON.stringify(await all(`select before_data, after_data from public.student_registry_audit where record_table in ('students', 'guardians')`));
    for (const key of ['student_name', 'guardian_name', 'guardian_phone', '"grade"', '"note"', '"intake"', '"name"', '"phone"', '"school"']) expect(personal).not.toContain(key);
    // Operational identifiers, states and dates are retained.
    const admissionAudit = await all(`select after_data from public.operations_audit where entity='admission_inquiries' and entity_id=$1 order by id`, [id]);
    expect(admissionAudit.at(-1).after_data).toMatchObject({ id, state: 'enrolled', converted_student_id: result.student_id, converted_enrollment_id: result.enrollment_id, first_choice_schedule_id: a.schedule });
    expect(Object.keys(admissionAudit.at(-1).after_data).sort()).toEqual([
      'consult_at', 'converted_at', 'converted_by', 'converted_enrollment_id', 'converted_schedule_id', 'converted_student_id', 'created_at', 'created_by',
      'first_choice_schedule_id', 'id', 'revision', 'second_choice_schedule_id', 'source', 'source_key', 'state', 'updated_at', 'updated_by',
    ]);
    const studentAudit = await one(`select after_data from public.student_registry_audit where record_table='students' and record_id=$1`, [result.student_id]);
    expect(studentAudit.after_data).toMatchObject({ id: result.student_id, status: 'active', registered_on: '2026-12-14' });
    const guardianAudit = await one(`select after_data from public.student_registry_audit where record_table='guardians' and after_data->>'student_id'=$1`, [result.student_id]);
    expect(guardianAudit.after_data).toMatchObject({ student_id: result.student_id, is_primary: true, has_name: true, has_phone: true });
  }, 60_000);
});
