import { afterEach, describe, expect, it } from 'vitest';
import { createOpsDb, OPS_MIGRATIONS, asActor, STUDENT_PROFILE } from './helpers/ops-db.js';

const NOW = '2099-11-16T01:00:00Z';
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const basic = [
  { weekday: 1, start_time: '15:00' },
  { weekday: 3, start_time: '17:30' },
  { weekday: 5, start_time: '20:00' },
];
const intensive = [
  { weekday: 2, start_time: '15:30' },
  { weekday: 4, start_time: '19:00' },
  { weekday: 6, start_time: '11:00' },
];
let db;
afterEach(async () => { if (db) await db.close(); db = null; });
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
async function student(name = '개별학생', status = 'active') {
  return (await one(`select public.admin_create_student($1,'중2','',$2,false,'','',null,'') id`, [name, status])).id;
}
async function save({ request = 1, studentId, expected = 0, mode = 'basic', slots = basic, from = '2099-01-01', to = null }) {
  return (await one(`select public.admin_save_individual_recurring_schedule($1,$2,$3,$4,$5::date,$6::date,$7::jsonb) v`,
    [uuid(request), studentId, expected, mode, from, to, JSON.stringify(slots)])).v;
}

describe('individual recurring schedule rules and security', () => {
  it('defines the canonical global-before-student lock order for every schedule and attendance writer', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const definitions = Object.fromEntries((await db.query(`
      select p.proname,pg_get_functiondef(p.oid) definition
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.proname in (
        'admin_create_class_session','admin_create_individual_class_session',
        'admin_save_individual_recurring_schedule','admin_register_student_with_individual_schedule',
        'reject_overlapping_attendance_expectation','deactivate_individual_schedule_for_student_lifecycle'
      )`)).rows.map(({ proname, definition }) => [proname, definition]));
    const globalLock = 'we-math:schedule-capacity';
    const studentLock = 'we-math:attendance-expectation:';
    expect(definitions.reject_overlapping_attendance_expectation.indexOf(globalLock)).toBeGreaterThan(-1);
    expect(definitions.reject_overlapping_attendance_expectation.indexOf(studentLock))
      .toBeGreaterThan(definitions.reject_overlapping_attendance_expectation.indexOf(globalLock));
    expect(definitions.admin_save_individual_recurring_schedule.indexOf(studentLock))
      .toBeGreaterThan(definitions.admin_save_individual_recurring_schedule.indexOf(globalLock));
    expect(definitions.admin_create_class_session.indexOf(studentLock))
      .toBeGreaterThan(definitions.admin_create_class_session.indexOf(globalLock));
    expect(definitions.admin_create_individual_class_session).toContain(globalLock);
    expect(definitions.admin_register_student_with_individual_schedule).toContain(globalLock);
    expect(definitions.deactivate_individual_schedule_for_student_lifecycle).toContain(studentLock);
    const triggers = (await db.query(`select tgname from pg_trigger where not tgisinternal and tgname in (
      'lock_capacity_for_individual_student_status','deactivate_individual_schedule_for_student_lifecycle',
      'reject_overlapping_attendance_expectation') order by tgname`)).rows.map(({ tgname }) => tgname);
    expect(triggers).toEqual([
      'deactivate_individual_schedule_for_student_lifecycle',
      'lock_capacity_for_individual_student_status',
      'reject_overlapping_attendance_expectation',
    ]);
  }, 120_000);

  it('registers student, guardian and required schedule atomically with payload-bound replay', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const register = (request, name, slots = basic) => one(`select public.admin_register_student_with_individual_schedule(
      $1,$2,'중2','원자중','active',false,'보호자','010-1111-2222','2099-01-01','메모','basic','2099-01-01',null,$3::jsonb) v`,
    [uuid(request), name, JSON.stringify(slots)]);
    const first = (await register(10, '원자등록')).v;
    expect(first).toMatchObject({
      result: 'registered',
      student_id: expect.any(String),
      student: {
        id: expect.any(String), name: '원자등록', grade: '중2', school: '원자중', status: 'active',
        is_test_data: false, registered_on: '2099-01-01', note: '메모',
      },
      primary_guardian: {
        id: expect.any(String), student_id: expect.any(String), is_primary: true,
        name: '보호자', phone: '010-1111-2222',
      },
      schedule: { student_id: expect.any(String), revision: 1, active: true },
    });
    expect(first.student.id).toBe(first.student_id);
    expect(first.primary_guardian.student_id).toBe(first.student_id);
    expect(first.schedule.student_id).toBe(first.student_id);
    expect((await one(`select public.admin_reconcile_individual_registration($1) v`, [uuid(10)])).v).toEqual(first);
    await db.query(`update public.individual_registration_requests set response='{"result":"registered","student_id":"22222222-2222-4222-8222-222222222222"}'::jsonb where request_id=$1`, [uuid(10)]);
    expect((await one(`select public.admin_reconcile_individual_registration($1) v`, [uuid(10)])).v).toEqual(first);
    expect(await one(`select public.admin_reconcile_individual_registration($1) v`, [uuid(999)])).toEqual({ v: null });
    expect(await one(`select count(*)::int students,(select count(*)::int from public.guardians where student_id=$1) guardians from public.students where id=$1`, [first.student_id]))
      .toEqual({ students: 1, guardians: 1 });
    expect((await register(10, '원자등록')).v).toEqual(first);
    expect(await one(`select count(*)::int n from public.students where name='원자등록'`)).toEqual({ n: 1 });
    await expect(register(10, '다른이름')).rejects.toThrow(/registration request conflict/);
    await expect(register(11, '실패등록', basic.slice(0, 2))).rejects.toThrow(/exactly 3/);
    await expect(db.query(`select public.admin_register_student_with_individual_schedule(
      $1,'날짜누락','중2','원자중','active',false,'보호자','010-1111-2222',null,'메모','basic','2099-01-01',null,$2::jsonb)`,
    [uuid(12), JSON.stringify(basic)])).rejects.toThrow(/registered date required/);
    expect(await one(`select count(*)::int n from public.students where name in ('실패등록','날짜누락')`)).toEqual({ n: 0 });
    expect(await one(`select count(*)::int n from public.guardians g join public.students s on s.id=g.student_id where s.name='실패등록'`)).toEqual({ n: 0 });
  }, 120_000);

  it('validates modes, lifecycle, operating hours and 30-minute starts, then reads current truth', async () => {
    db = await createOpsDb(OPS_MIGRATIONS, { supabaseDefaultPrivileges: true });
    const id = await student();
    await expect(save({ studentId: id, slots: basic.slice(0, 2) })).rejects.toThrow(/basic mode requires exactly 3 weekdays/);
    await expect(save({ request: 2, studentId: id, mode: 'intensive', slots: intensive.slice(0, 2) })).rejects.toThrow(/intensive mode requires 2 weekdays and Saturday/);
    await expect(save({ request: 3, studentId: id, slots: [{ weekday: 1, start_time: '15:15' }, ...basic.slice(1)] })).rejects.toThrow(/30-minute starts required/);
    await expect(save({ request: 4, studentId: id, slots: [{ weekday: 1, start_time: '14:30' }, ...basic.slice(1)] })).rejects.toThrow(/slot outside operating hours/);
    const paused = await student('휴원', 'paused');
    await expect(save({ request: 5, studentId: paused })).rejects.toThrow(/active student required/);

    const saved = await save({ request: 6, studentId: id, mode: 'intensive', slots: intensive });
    expect(saved.schedule).toMatchObject({ student_id: id, mode: 'intensive', revision: 1, active: true });
    expect(saved.schedule.slots).toEqual([
      { duration_minutes: 120, start_time: '15:30', weekday: 2 },
      { duration_minutes: 120, start_time: '19:00', weekday: 4 },
      { duration_minutes: 180, start_time: '11:00', weekday: 6 },
    ]);
    expect((await one(`select public.admin_get_individual_recurring_schedule($1) v`, [id])).v).toEqual(saved.schedule);

    await asActor(db, { uid: STUDENT_PROFILE, admin: false });
    await expect(db.query(`select public.admin_get_individual_recurring_schedule($1)`, [id])).rejects.toThrow(/admin required/);
    await expect(db.query(`select public.admin_reconcile_individual_registration($1)`, [uuid(999)])).rejects.toThrow(/admin required/);
    const grants = (await db.query(`select routine_name,grantee from information_schema.routine_privileges
      where routine_schema='public' and routine_name in (
        'admin_get_individual_recurring_schedule','admin_save_individual_recurring_schedule','admin_reconcile_individual_registration'
      ) and grantee in ('anon','authenticated','service_role') order by 1,2`)).rows;
    expect(grants).toEqual([
      { routine_name: 'admin_get_individual_recurring_schedule', grantee: 'authenticated' },
      { routine_name: 'admin_reconcile_individual_registration', grantee: 'authenticated' },
      { routine_name: 'admin_save_individual_recurring_schedule', grantee: 'authenticated' },
    ]);
  }, 120_000);

  it('shares capacity and same-student overlap guards with manual and legacy recurring writers in both orders', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const ids = [];
    for (let n = 1; n <= 7; n += 1) ids.push(await student(`정원${n}`));
    for (let n = 0; n < 6; n += 1) await save({ request: 20 + n, studentId: ids[n] });
    await expect(save({ request: 29, studentId: ids[6] })).rejects.toThrow(/schedule capacity exceeded/);
    const capacityCourse = (await one(`insert into public.courses(name) values('역방향정원') returning id`)).id;
    const capacityGroup = (await one(`insert into public.class_groups(course_id,name) values($1,'역방향반') returning id`, [capacityCourse])).id;
    await one(`select public.admin_create_class_schedule($1,1,'15:00',120,6,10,15,'2099-01-01',null) id`, [capacityGroup]);
    await expect(db.query(`insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3)`,
      [ids[6], capacityCourse, capacityGroup])).rejects.toThrow(/schedule capacity exceeded/);
    await db.query(`update public.individual_recurring_schedules set active=false where student_id=any($1::uuid[])`, [ids.slice(0, 6)]);
    const manual = await student('수동먼저');
    await db.query(`select public.admin_create_individual_class_session($1,'2099-11-16T06:30:00Z','2099-11-16T08:00:00Z')`, [manual]);
    await expect(save({ request: 30, studentId: manual, slots: [{ weekday: 1, start_time: '15:00' }, ...basic.slice(1)] })).rejects.toThrow(/overlap/);

    const recurring = await student('정기먼저');
    await save({ request: 31, studentId: recurring, slots: [{ weekday: 1, start_time: '15:00' }, ...basic.slice(1)] });
    await expect(db.query(`select public.admin_create_individual_class_session($1,'2099-11-16T06:30:00Z','2099-11-16T08:00:00Z')`, [recurring])).rejects.toThrow(/overlap/);

    const course = (await one(`insert into public.courses(name) values('교차') returning id`)).id;
    const group = (await one(`insert into public.class_groups(course_id,name) values($1,'기존반') returning id`, [course])).id;
    await one(`select public.admin_create_class_schedule($1,1,'15:00',120,6,10,15,'2099-01-01',null) id`, [group]);
    const cross = await student('교차학생');
    await save({ request: 32, studentId: cross });
    await expect(db.query(`insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3)`, [cross, course, group])).rejects.toThrow(/overlap/);
    const enrolledFirst = await student('그룹먼저');
    await db.query(`insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3)`, [enrolledFirst, course, group]);
    await expect(save({ request: 33, studentId: enrolledFirst })).rejects.toThrow(/overlap/);
  }, 120_000);

  it('rejects cross-KST-date manual group sessions before writes and preserves same-date capacity accounting', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const course = (await one(`insert into public.courses(name) values('자정경계') returning id`)).id;
    const group = (await one(`insert into public.class_groups(course_id,name) values($1,'자정경계반') returning id`, [course])).id;
    const ids = [];
    for (let n = 0; n < 7; n += 1) {
      ids.push(await student(`자정경계${n}`));
      await db.query(`insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3)`, [ids[n], course, group]);
    }

    await expect(db.query(`select public.admin_create_class_session($1,'2099-11-16T14:00:00Z','2099-11-16T16:00:00Z',8)`, [group]))
      .rejects.toThrow(/same Asia\/Seoul calendar date/);
    expect(await one(`select count(*)::int sessions,(select count(*)::int from public.attendance_records) attendance from public.class_sessions where class_group_id=$1`, [group]))
      .toEqual({ sessions: 0, attendance: 0 });

    await expect(db.query(`select public.admin_create_class_session($1,'2099-11-16T12:00:00Z','2099-11-16T14:59:59Z',8)`, [group]))
      .rejects.toThrow(/schedule capacity exceeded/);
    await db.query(`delete from public.enrollments where student_id=$1`, [ids[6]]);
    await expect(db.query(`select public.admin_create_class_session($1,'2099-11-16T12:00:00Z','2099-11-16T14:59:59Z',8)`, [group]))
      .resolves.toBeTruthy();
    expect(await one(`select count(*)::int sessions,(select count(*)::int from public.attendance_records) attendance from public.class_sessions where class_group_id=$1`, [group]))
      .toEqual({ sessions: 1, attendance: 6 });
    expect(await one(`select private.schedule_capacity_exceeded() exceeded`)).toEqual({ exceeded: false });
  }, 120_000);

  it('counts manual group attendance in max-6 capacity in both writer orders without counting generated group rows twice', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const course = (await one(`insert into public.courses(name) values('수동그룹정원') returning id`)).id;
    const group = (await one(`insert into public.class_groups(course_id,name) values($1,'수동그룹') returning id`, [course])).id;
    const ids = [];
    for (let n = 0; n < 13; n += 1) {
      ids.push(await student(`수동정원${n}`));
      if (n < 6) await db.query(`insert into public.enrollments(student_id,course_id,class_group_id) values($1,$2,$3)`, [ids[n], course, group]);
    }
    await db.query(`select public.admin_create_class_session($1,'2099-11-16T06:00:00Z','2099-11-16T08:00:00Z',8)`, [group]);
    await expect(save({ request: 34, studentId: ids[6] })).rejects.toThrow(/schedule capacity exceeded/);

    await db.query(`update public.class_sessions set status='cancelled' where class_group_id=$1`, [group]);
    for (let n = 7; n < 13; n += 1) await save({ request: 35 + n, studentId: ids[n] });
    await expect(db.query(`select public.admin_create_class_session($1,'2099-11-23T06:00:00Z','2099-11-23T08:00:00Z',8)`, [group]))
      .rejects.toThrow(/schedule capacity exceeded/);

    await db.query(`update public.individual_recurring_schedules set active=false`);
    await one(`select public.admin_create_class_schedule($1,1,'15:00',120,6,10,15,'2099-01-01',null) id`, [group]);
    await db.query(`select private.run_operations_tick($1,'service')`, [NOW]);
    const generated = await db.query(`select source_key from private.schedule_occupancy_sources() where source_key like 'group-session:%'`);
    expect(generated.rows).toHaveLength(0);
  }, 120_000);

  it('rejects malformed trusted recurring sources and wrong individual slot owners', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const owner = await student('소유학생');
    const other = await student('다른학생');
    await save({ request: 45, studentId: owner });
    const slot = (await one(`select id from public.individual_recurring_schedule_slots where schedule_id=(select id from public.individual_recurring_schedules where student_id=$1 and active) limit 1`, [owner])).id;
    const course = (await one(`insert into public.courses(name) values('출처검증') returning id`)).id;
    const group = (await one(`insert into public.class_groups(course_id,name) values($1,'출처검증반') returning id`, [course])).id;
    const groupSchedule = (await one(`select public.admin_create_class_schedule($1,1,'18:00',120,6,10,15,'2099-01-01',null) id`, [group])).id;
    await expect(db.exec(`begin; select private.begin_trusted('system'); insert into public.class_sessions(class_group_id,starts_at,ends_at,individual_schedule_slot_id,session_date) values('${group}','2099-11-16T06:00Z','2099-11-16T08:00Z','${slot}','2099-11-16'); commit`))
      .rejects.toThrow(/source owner mismatch/);
    await db.exec(`rollback`);
    await expect(db.exec(`begin; select private.begin_trusted('system'); insert into public.class_sessions(individual_student_id,starts_at,ends_at,schedule_id,session_date) values('${owner}','2099-11-16T06:00Z','2099-11-16T08:00Z','${groupSchedule}','2099-11-16'); commit`))
      .rejects.toThrow(/source owner mismatch/);
    await db.exec(`rollback`);
    await expect(db.exec(`begin; select private.begin_trusted('system'); insert into public.class_sessions(individual_student_id,starts_at,ends_at,individual_schedule_slot_id,session_date) values('${other}','2099-11-16T06:00Z','2099-11-16T08:00Z','${slot}','2099-11-16'); commit`))
      .rejects.toThrow(/source owner mismatch/);
    await db.exec(`rollback`);
    await db.exec(`begin; select private.begin_trusted('system'); insert into public.class_sessions(individual_student_id,starts_at,ends_at,individual_schedule_slot_id,session_date) values('${owner}','2099-11-23T06:00Z','2099-11-23T08:00Z','${slot}','2099-11-23'); select private.end_trusted(); commit`);
    const validSession = (await one(`select id from public.class_sessions where individual_student_id=$1 and session_date='2099-11-23'`, [owner])).id;
    await expect(db.query(`insert into public.attendance_records(student_id,scheduled_at,status,class_session_id) values($1,'2099-11-23T06:00Z','scheduled',$2)`, [other, validSession]))
      .rejects.toThrow(/attendance student owner mismatch/);
  }, 120_000);

  it('intersects group schedule dates with the enrollment effective window', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const id = await student('기간교차');
    const course = (await one(`insert into public.courses(name) values('기간과정') returning id`)).id;
    const group = (await one(`insert into public.class_groups(course_id,name) values($1,'기간반') returning id`, [course])).id;
    await one(`select public.admin_create_class_schedule($1,1,'15:00',120,6,10,15,'2099-01-01',null) id`, [group]);
    await db.query(`insert into public.enrollments(student_id,course_id,class_group_id,enrolled_on,ended_on) values($1,$2,$3,'2098-01-01','2098-12-31')`, [id, course, group]);
    await expect(save({ request: 46, studentId: id })).resolves.toMatchObject({ result: 'saved' });
  }, 120_000);
});

describe('individual recurring operations tick and safe updates', () => {
  it('deactivates schedules on pause or withdrawal, cancels only untouched future obligations, and never resurrects on return', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const id = await student('수명주기');
    await save({ request: 47, studentId: id, slots: [{ weekday: 1, start_time: '15:00' }, { weekday: 2, start_time: '16:30' }, { weekday: 5, start_time: '20:00' }] });
    await db.query(`select private.run_operations_tick($1,'service')`, [NOW]);
    await db.exec(`reset all`); await asActor(db);
    const today = await one(`select s.id session_id,r.id attendance_id from public.class_sessions s join public.attendance_records r on r.class_session_id=s.id where s.individual_student_id=$1 and s.session_date='2099-11-16'`, [id]);
    await db.exec(`select private.begin_trusted('kiosk'); update public.attendance_records set status='present',checked_in_at='2099-11-16T06:59Z',check_in_source='kiosk' where id='${today.attendance_id}'; select private.end_trusted()`);
    await db.exec(`reset all`); await asActor(db);
    await db.query(`select public.admin_update_student($1,'수명주기','중2','',$2,'','','2099-01-01','')`, [id, 'paused']);
    expect(await one(`select active from public.individual_recurring_schedules where student_id=$1`, [id])).toEqual({ active: false });
    expect(await one(`select status from public.class_sessions where id=$1`, [today.session_id])).toEqual({ status: 'scheduled' });
    expect(await one(`select status from public.class_sessions where individual_student_id=$1 and session_date='2099-11-17'`, [id])).toEqual({ status: 'cancelled' });
    expect(await one(`select count(*)::int n from public.attendance_records r join public.class_sessions s on s.id=r.class_session_id where s.individual_student_id=$1 and s.session_date='2099-11-17' and s.status='scheduled' and r.status='scheduled'`, [id])).toEqual({ n: 0 });
    await db.query(`select public.admin_update_student($1,'수명주기','중2','',$2,'','','2099-01-01','')`, [id, 'returning']);
    expect((await one(`select public.admin_get_individual_recurring_schedule($1) v`, [id])).v).toBeNull();
    expect(await one(`select count(*)::int n from public.individual_recurring_schedule_audit where schedule_id=(select id from public.individual_recurring_schedules where student_id=$1) and action='UPDATE'`, [id])).toEqual({ n: 1 });
  }, 120_000);

  it('idempotently generates today/tomorrow sessions and one attendance row without double-counting runtime rows', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const id = await student();
    const slots = [{ weekday: 1, start_time: '15:00' }, { weekday: 2, start_time: '16:30' }, { weekday: 5, start_time: '20:00' }];
    await save({ request: 40, studentId: id, slots });
    const first = (await one(`select private.run_operations_tick($1,'service') v`, [NOW])).v;
    const second = (await one(`select private.run_operations_tick($1,'service') v`, [NOW])).v;
    expect(first.generation).toMatchObject({ sessions_created: 2, records_created: 2 });
    expect(second.generation).toMatchObject({ sessions_created: 0, records_created: 0 });
    const rows = (await db.query(`select s.class_group_id,s.individual_student_id,s.individual_schedule_slot_id,s.session_date::text d,s.created_via,r.student_id from public.class_sessions s join public.attendance_records r on r.class_session_id=s.id order by s.session_date`)).rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ class_group_id: null, individual_student_id: id, d: '2099-11-16', created_via: 'system', student_id: id });
    expect(rows[0].individual_schedule_slot_id).toBeTruthy();
    const sources = (await db.query(`select source_key from private.schedule_occupancy_sources() where source_key like 'individual-recurring:%' or source_key like 'individual-session:%'`)).rows;
    expect(sources.filter((x) => x.source_key.startsWith('individual-recurring:'))).toHaveLength(3);
    expect(sources.filter((x) => x.source_key.startsWith('individual-session:'))).toHaveLength(0);
  }, 120_000);

  it('on update cancels only untouched future generated rows and preserves manual, started and historical facts', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const id = await student();
    await save({ request: 50, studentId: id, slots: [{ weekday: 1, start_time: '15:00' }, { weekday: 2, start_time: '16:30' }, { weekday: 5, start_time: '20:00' }] });
    await db.query(`select private.run_operations_tick($1,'service')`, [NOW]);
    await db.exec(`reset all`); await asActor(db);
    const future = (await one(`select s.id session_id,r.id attendance_id from public.class_sessions s join public.attendance_records r on r.class_session_id=s.id where s.session_date='2099-11-17'`));
    await db.exec(`select private.begin_trusted('kiosk'); update public.attendance_records set status='present',checked_in_at='2099-11-17T07:31:00Z',check_in_source='kiosk' where id='${future.attendance_id}'; select private.end_trusted()`);
    await db.exec(`reset all`); await asActor(db);
    const manual = (await one(`select public.admin_create_individual_class_session($1,'2099-11-18T07:00:00Z','2099-11-18T08:00:00Z') id`, [id])).id;
    await expect(save({
      request: 54,
      studentId: id,
      expected: 1,
      slots: [{ weekday: 1, start_time: '18:00' }, { weekday: 2, start_time: '16:30' }, { weekday: 5, start_time: '20:00' }],
    })).rejects.toThrow(/overlap/);
    const updated = await save({ request: 51, studentId: id, expected: 1, slots: [{ weekday: 1, start_time: '18:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' }] });
    expect(updated.schedule.revision).toBe(2);
    expect((await one(`select status from public.class_sessions where id=$1`, [future.session_id])).status).toBe('scheduled');
    expect((await one(`select status,individual_schedule_slot_id from public.class_sessions where id=$1`, [manual]))).toEqual({ status: 'scheduled', individual_schedule_slot_id: null });
    const untouched = await student('취소대상');
    await save({ request: 52, studentId: untouched, slots: [{ weekday: 1, start_time: '20:00' }, { weekday: 2, start_time: '19:30' }, { weekday: 5, start_time: '15:00' }] });
    await db.query(`select private.run_operations_tick($1,'service')`, [NOW]);
    await db.exec(`reset all`); await asActor(db);
    await save({ request: 53, studentId: untouched, expected: 1, slots: basic });
    expect((await one(`select status from public.class_sessions where individual_student_id=$1 and session_date='2099-11-17'`, [untouched])).status).toBe('cancelled');
  }, 120_000);
});
