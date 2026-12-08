import { afterEach, describe, expect, it } from 'vitest';
import { createOpsDb, asActor, OPS_MIGRATIONS, ADMIN, STUDENT_PROFILE } from './helpers/ops-db.js';
import { assignmentMatchesIntent, canonicalOccupancy, canonicalPlanner, intervalMinRemaining, validSaveEnvelope } from '../src/portal/consultation-schedule.js';
import { occupancyGrid } from './helpers/schedule-occupancy-grid.js';

const MIGRATION = '20261208500000_consultation_schedule_planner.sql';
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let db;
afterEach(async () => { if (db) await db.close(); db = null; });
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];

async function boot() {
  db = await createOpsDb(OPS_MIGRATIONS.includes(MIGRATION) ? OPS_MIGRATIONS : [...OPS_MIGRATIONS, MIGRATION], { supabaseDefaultPrivileges: true });
  await asActor(db);
}
async function inquiry(n = 1) {
  const id = (await one(`select public.admin_create_admission_inquiry($1,'학생'||$2,'중2','보호자','01011110000','') id`, [uuid(n), String(n)])).id;
  let revision = (await one(`select revision from public.admission_inquiries where id=$1`, [id])).revision;
  await db.query(`select public.admin_transition_admission($1,$2,'consult_scheduled','2026-12-10T07:00:00Z',null)`, [id, revision]);
  revision = (await one(`select revision from public.admission_inquiries where id=$1`, [id])).revision;
  await db.query(`select public.admin_transition_admission($1,$2,'consulted',null,null)`, [id, revision]);
  return id;
}
const basic = [
  { weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' },
];
const intensive = [
  { weekday: 2, start_time: '15:30' }, { weekday: 4, start_time: '19:00' }, { weekday: 6, start_time: '11:00' },
];
async function save({ request = 100, id, expected = 0, mode = 'basic', status = 'consulting', reviewed = true, slots = basic, course = '중2 수학', unit = '일차함수' }) {
  return (await one(`select public.admin_save_schedule_assignment($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) v`,
    [uuid(request), id, expected, course, unit, mode, status, reviewed, JSON.stringify(slots)])).v;
}

describe('consultation schedule planner security', () => {
  it('is admin-only, enables RLS, revokes direct writes and fixes definer search paths', async () => {
    await boot();
    const id = await inquiry();
    for (const actor of [{ uid: STUDENT_PROFILE, admin: false }, { uid: null, admin: false }, { uid: null, admin: true }]) {
      await asActor(db, actor);
      await expect(db.query(`select public.admin_schedule_planner()`)).rejects.toThrow(/admin required/);
      await expect(db.query(`select public.admin_save_schedule_assignment($1,$2,0,'과정','단원','basic','consulting',true,$3::jsonb)`, [uuid(90), id, JSON.stringify(basic)])).rejects.toThrow(/admin required/);
    }
    await asActor(db);
    const grants = await one(`select
      has_table_privilege('anon','public.schedule_assignments','select,insert,update,delete') anon_any,
      has_table_privilege('authenticated','public.schedule_assignments','insert,update,delete,truncate') auth_write,
      has_table_privilege('authenticated','public.schedule_assignments','select') auth_read,
      (select relrowsecurity from pg_class where oid='public.schedule_assignments'::regclass) rls`);
    expect(grants).toEqual({ anon_any: false, auth_write: false, auth_read: true, rls: true });
    const unsafe = (await db.query(`select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and proname like 'admin_%schedule_%' and coalesce(array_to_string(proconfig,','),'') not like '%search_path=%'`)).rows;
    expect(unsafe).toEqual([]);
  }, 60_000);
});

describe('consultation schedule planner rules and atomic capacity', () => {
  it('enforces exact mode slots, hours, 30-minute starts and explicit mix review', async () => {
    await boot(); const id = await inquiry();
    await expect(save({ id, slots: basic.slice(0, 2) })).rejects.toThrow(/basic mode requires exactly 3 weekdays/);
    await expect(save({ id, slots: [...basic.slice(0, 2), { weekday: 6, start_time: '11:00' }] })).rejects.toThrow(/basic mode requires exactly 3 weekdays/);
    await expect(save({ id, mode: 'intensive', slots: intensive.slice(0, 2) })).rejects.toThrow(/intensive mode requires 2 weekdays and Saturday/);
    await expect(save({ id, slots: [{ weekday: 1, start_time: '14:30' }, ...basic.slice(1)] })).rejects.toThrow(/slot outside operating hours/);
    await expect(save({ id, slots: [{ weekday: 1, start_time: '15:15' }, ...basic.slice(1)] })).rejects.toThrow(/30-minute starts required/);
    await expect(save({ id, reviewed: false })).rejects.toThrow(/course mix review required/);
    expect(await save({ id })).toMatchObject({ result: 'saved', assignment: { revision: 1, status: 'consulting', mode: 'basic' }, occupancy: expect.any(Array) });
    expect(await save({ request: 101, id, expected: 1, mode: 'intensive', slots: intensive, status: 'paused', reviewed: false })).toMatchObject({ assignment: { revision: 2, status: 'paused' } });
  }, 60_000);

  it('fails closed above six, excludes paused/ended, and returns interval occupancy plus course mix', async () => {
    await boot();
    const ids = [];
    for (let n = 1; n <= 7; n += 1) ids.push(await inquiry(n));
    for (let n = 0; n < 6; n += 1) await save({ request: 200 + n, id: ids[n], status: ['consulting', 'trial', 'confirmed'][n % 3] });
    const view = await one(`select public.admin_schedule_planner() v`);
    const monday = view.v.occupancy.find((x) => x.weekday === 1 && x.start_time === '15:00');
    expect(monday).toMatchObject({ confirmed: 2, tentative: 4, remaining: 0 });
    expect(monday.mix).toEqual(expect.arrayContaining([expect.objectContaining({ label: '중2 · 중2 수학 · 일차함수', count: 6 })]));
    await expect(save({ request: 299, id: ids[6] })).rejects.toThrow(/schedule capacity exceeded/);
    await save({ request: 300, id: ids[0], expected: 1, status: 'paused', reviewed: false });
    expect(await save({ request: 301, id: ids[6] })).toMatchObject({ result: 'saved' });
    await save({ request: 302, id: ids[1], expected: 1, status: 'ended', reviewed: false });
    const after = (await one(`select public.admin_schedule_planner() v`)).v.occupancy.find((x) => x.weekday === 1 && x.start_time === '15:00');
    expect(after).toMatchObject({ confirmed: 2, tentative: 3, remaining: 1 });
  }, 60_000);

  it('Phase D — returns exactly the canonical grid and save envelope the admin client validates', async () => {
    await boot(); const id = await inquiry();
    const empty = (await one(`select public.admin_schedule_planner() v`)).v;
    expect(canonicalOccupancy(empty.occupancy, empty.capacity)?.size).toBe(88);
    expect(empty.occupancy).toEqual(occupancyGrid());
    const response = await save({ request: 500, id });
    const intent = { inquiry: id, expected: 0, course: '중2 수학', unit: '일차함수', mode: 'basic', status: 'consulting', reviewed: true, slots: basic };
    expect(validSaveEnvelope(response, intent, 6)).toBe(true);
    const after = (await one(`select public.admin_schedule_planner() v`)).v;
    expect(canonicalOccupancy(after.occupancy, after.capacity)).not.toBeNull();
    expect(intervalMinRemaining(after.occupancy, 1, '15:00', after.capacity)).toBe(5);
    // Phase E: the real envelope and planner row prove exactly the submitted intent, and nothing else.
    const stored = after.assignments.find((row) => row.inquiry_id === id);
    expect(assignmentMatchesIntent(stored, intent)).toBe(true);
    expect(validSaveEnvelope(response, { ...intent, unit: '방정식' }, 6)).toBe(false);
    expect(assignmentMatchesIntent(stored, { ...intent, expected: 1 })).toBe(false);
    // A same-request replay returns the same canonical envelope, still proving the original intent.
    expect(validSaveEnvelope(await save({ request: 500, id }), intent, 6)).toBe(true);
    // An intensive save stores the derived Saturday 180-minute interval the client expects.
    const next = { ...intent, expected: 1, mode: 'intensive', slots: intensive };
    expect(validSaveEnvelope(await save({ request: 501, id, expected: 1, mode: 'intensive', slots: intensive }), next, 6)).toBe(true);
    const intensiveRow = (await one(`select public.admin_schedule_planner() v`)).v.assignments.find((row) => row.inquiry_id === id);
    expect(assignmentMatchesIntent(intensiveRow, next)).toBe(true);
  }, 60_000);

  it('uses revision CAS and payload-bound request idempotency', async () => {
    await boot(); const id = await inquiry();
    const first = await save({ request: 400, id });
    expect(await save({ request: 400, id })).toEqual(first);
    await expect(save({ request: 400, id, course: '다른 과정' })).rejects.toThrow(/schedule request conflict/);
    await expect(db.query(
      `select public.admin_save_schedule_assignment($1,$2,null,'중2 수학','일차함수','basic','consulting',true,$3::jsonb)`,
      [uuid(1401), id, JSON.stringify(basic)],
    )).rejects.toThrow(/schedule assignment changed/);
    await expect(save({ request: 401, id, expected: 9 })).rejects.toThrow(/schedule assignment changed/);
    expect((await one(`select count(*)::int n from public.schedule_assignments`)).n).toBe(1);
  }, 60_000);

  it('serializes every occupancy writer and rejects enrollment writes above academy capacity', async () => {
    await boot();
    const ids = [];
    for (let n = 1; n <= 6; n += 1) ids.push(await inquiry(n));
    for (let n = 0; n < 6; n += 1) await save({ request: 700 + n, id: ids[n], status: 'confirmed' });

    const course = (await one(`insert into public.courses(name) values('정원 검증 과정') returning id`)).id;
    const group = (await one(`insert into public.class_groups(course_id,name) values($1,'정원 검증반') returning id`, [course])).id;
    await one(`select public.admin_create_class_schedule($1,1,'15:00',120,8,10,15,'2026-01-01',null) id`, [group]);
    const student = (await one(`select public.admin_create_student('정원초과학생','중2','','active',false,'','',null,'') id`)).id;

    await expect(db.query(
      `insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3)`,
      [student, course, group],
    )).rejects.toThrow(/schedule capacity exceeded/);
    expect((await one(`select count(*)::int n from public.enrollments where student_id=$1`, [student])).n).toBe(0);

    const source = (await one(`select pg_get_functiondef('public.admin_save_schedule_assignment(uuid,uuid,integer,text,text,text,text,boolean,jsonb)'::regprocedure) def`)).def;
    expect(source).toContain('pg_try_advisory_xact_lock');
    expect(source.indexOf('pg_try_advisory_xact_lock')).toBeLessThan(source.indexOf('schedule_assignment_requests'));
    const guards = await db.query(`select pg_get_triggerdef(oid) def from pg_trigger where tgname like 'check_schedule_capacity_for_%' order by tgname`);
    expect(guards.rows).toHaveLength(5);
    for (const row of guards.rows) expect(row.def).toContain('DEFERRABLE INITIALLY DEFERRED');
  }, 60_000);

  it('rejects seven overlapping enrollments outside the planner display grid', async () => {
    await boot();
    const course = (await one(`insert into public.courses(name) values('격자 밖 과정') returning id`)).id;
    const group = (await one(`insert into public.class_groups(course_id,name) values($1,'일요일반') returning id`, [course])).id;
    await one(`select public.admin_create_class_schedule($1,7,'10:00',120,8,10,15,'2026-01-01',null) id`, [group]);

    for (let n = 1; n <= 6; n += 1) {
      const student = (await one(`select public.admin_create_student($1,'중2','','active',false,'','',null,'') id`, [`일요일학생${n}`])).id;
      await db.query(`insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3)`, [student, course, group]);
    }
    const seventh = (await one(`select public.admin_create_student('일요일학생7','중2','','active',false,'','',null,'') id`)).id;
    await expect(db.query(
      `insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3)`,
      [seventh, course, group],
    )).rejects.toThrow(/schedule capacity exceeded/);
  }, 60_000);

  it('rejects future schedules that would activate above academy capacity', async () => {
    await boot();
    const course = (await one(`insert into public.courses(name) values('미래 과정') returning id`)).id;
    const group = (await one(`insert into public.class_groups(course_id,name) values($1,'미래반') returning id`, [course])).id;
    await one(`select public.admin_create_class_schedule($1,1,'15:00',120,8,10,15,'2027-01-05',null) id`, [group]);

    for (let n = 1; n <= 6; n += 1) {
      const student = (await one(`select public.admin_create_student($1,'중2','','active',false,'','',null,'') id`, [`미래학생${n}`])).id;
      await db.query(`insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3)`, [student, course, group]);
    }
    const seventh = (await one(`select public.admin_create_student('미래학생7','중2','','active',false,'','',null,'') id`)).id;
    await expect(db.query(
      `insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3)`,
      [seventh, course, group],
    )).rejects.toThrow(/schedule capacity exceeded/);
  }, 60_000);

  it('keeps occupancy at six when a scheduled inquiry is converted to enrollment', async () => {
    await boot();
    const ids = [];
    for (let n = 1; n <= 6; n += 1) ids.push(await inquiry(n));
    for (let n = 0; n < 6; n += 1) await save({ request: 800 + n, id: ids[n], status: 'confirmed' });

    const course = (await one(`insert into public.courses(name) values('전환 과정') returning id`)).id;
    const group = (await one(`insert into public.class_groups(course_id,name) values($1,'전환반') returning id`, [course])).id;
    const schedule = (await one(`select public.admin_create_class_schedule($1,1,'15:00',120,8,10,15,'2026-01-01',null) id`, [group])).id;
    await db.query(`update public.admission_inquiries set first_choice_schedule_id=$2 where id=$1`, [ids[0], schedule]);
    const revision = (await one(`select revision from public.admission_inquiries where id=$1`, [ids[0]])).revision;

    const converted = (await one(
      `select public.admin_convert_admission($1,$2,1,null,'2026-12-07') v`,
      [ids[0], revision],
    )).v;
    expect(converted.result).toBe('converted');
    const view = (await one(`select public.admin_schedule_planner() v`)).v;
    const row = view.occupancy.find((x) => x.weekday === 1 && x.start_time === '15:00');
    expect(row).toMatchObject({ confirmed: 6, remaining: 0 });
    // Phase F: the live planner keeps the converted inquiry's assignment but no longer lists the
    // inquiry. The client validator accepts that real response and keeps the row out of every lookup.
    expect(view.assignments.some((assignment) => assignment.inquiry_id === ids[0])).toBe(true);
    expect(view.inquiries.some((inquiry) => inquiry.id === ids[0])).toBe(false);
    const planner = canonicalPlanner(view);
    expect(planner).not.toBeNull();
    expect(planner.assignmentFor(ids[0])).toBeNull();
    expect(planner.assignmentFor(ids[1])).toMatchObject({ inquiry_id: ids[1], status: 'confirmed' });
  }, 60_000);

  it('Phase F — the live planner response passes the identity-complete validator', async () => {
    await boot();
    const empty = (await one(`select public.admin_schedule_planner() v`)).v;
    expect(canonicalPlanner(empty)?.inquiries).toEqual([]);
    const a = await inquiry(1); const b = await inquiry(2);
    await save({ request: 900, id: a });
    await save({ request: 901, id: b, mode: 'intensive', slots: intensive, status: 'paused', reviewed: false });
    const planner = canonicalPlanner((await one(`select public.admin_schedule_planner() v`)).v);
    expect(planner).not.toBeNull();
    expect(planner.inquiries.map((row) => row.id).sort()).toEqual([a, b].sort());
    expect(planner.assignmentFor(a)).toMatchObject({ inquiry_id: a, revision: 1, mode: 'basic' });
    expect(planner.assignmentFor(b)).toMatchObject({ inquiry_id: b, revision: 1, mode: 'intensive', status: 'paused' });
  }, 60_000);

  it('counts active enrollments on recurring class schedules and does not double-count converted inquiries', async () => {
    await boot();
    const course = (await one(`insert into public.courses(name) values('기존 과정') returning id`)).id;
    const group = (await one(`insert into public.class_groups(course_id,name) values($1,'A반') returning id`, [course])).id;
    const schedule = (await one(`select public.admin_create_class_schedule($1,1,'15:00',120,8,10,15,'2026-01-01',null) id`, [group])).id;
    for (let n = 0; n < 2; n += 1) {
      const student = (await one(`select public.admin_create_student($1,'중2','','active',false,'','',null,'') id`, ['재원' + n])).id;
      await db.query(`insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3)`, [student, course, group]);
    }
    const id = await inquiry();
    await save({ request: 500, id, status: 'confirmed' });
    let row = (await one(`select public.admin_schedule_planner() v`)).v.occupancy.find((x) => x.weekday === 1 && x.start_time === '15:00');
    expect(row).toMatchObject({ confirmed: 3, remaining: 3 });
    expect(row.mix).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: '중2 · 기존 과정 · A반', count: 2 }),
      expect.objectContaining({ label: '중2 · 중2 수학 · 일차함수', count: 1 }),
    ]));
    const student = (await one(`select public.admin_create_student('전환학생','중2','','active',false,'','',null,'') id`)).id;
    const enrollment = (await one(`insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3) returning id`, [student, course, group])).id;
    await db.exec(`set session_replication_role=replica`);
    await db.query(`update public.admission_inquiries set state='enrolled', converted_student_id=$2,converted_enrollment_id=$3,converted_schedule_id=$4,converted_by=$5,converted_at=now() where id=$1`, [id, student, enrollment, schedule, ADMIN]);
    await db.exec(`set session_replication_role=origin`);
    row = (await one(`select public.admin_schedule_planner() v`)).v.occupancy.find((x) => x.weekday === 1 && x.start_time === '15:00');
    expect(row).toMatchObject({ confirmed: 3, remaining: 3 });
    await db.query(`update public.enrollments set status='completed', ended_on=current_date where id=$1`, [enrollment]);
    row = (await one(`select public.admin_schedule_planner() v`)).v.occupancy.find((x) => x.weekday === 1 && x.start_time === '15:00');
    expect(row).toMatchObject({ confirmed: 2, remaining: 4 });
  }, 60_000);

  it('stores only privacy-safe audit allowlist fields and makes audit immutable', async () => {
    await boot(); const id = await inquiry(); await save({ request: 600, id, course: '비밀과정', unit: '비밀단원' });
    const audit = await one(`select id,after_data from public.schedule_assignment_audit order by id desc limit 1`);
    expect(audit.after_data).toMatchObject({ inquiry_id: id, status: 'consulting', mode: 'basic', revision: 1 });
    expect(JSON.stringify(audit.after_data)).not.toContain('비밀과정');
    expect(JSON.stringify(audit.after_data)).not.toContain('비밀단원');
    await expect(db.query(`delete from public.schedule_assignment_audit where id=$1`, [audit.id])).rejects.toThrow(/immutable/);
  }, 60_000);
});
