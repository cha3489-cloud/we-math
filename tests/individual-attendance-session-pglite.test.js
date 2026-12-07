import { afterEach, describe, expect, it } from 'vitest';
import { createOpsDb, OPS_MIGRATIONS, asActor, issueTestCode, testVerifier } from './helpers/ops-db.js';

let db;
afterEach(async () => { if (db) await db.close(); db = null; });

describe('individual attendance sessions', () => {
  it('creates one attendance expectation for an active student without an enrollment or class name', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    await asActor(db);
    const student = (await db.query(`select public.admin_create_student('개별학생', '중2') as id`)).rows[0].id;

    const session = (await db.query(
      `select public.admin_create_individual_class_session($1, '2099-11-16T07:00:00Z', '2099-11-16T09:00:00Z') as id`,
      [student],
    )).rows[0].id;

    const rows = (await db.query(`
      select s.class_group_id, s.individual_student_id, s.capacity,
             r.student_id, r.status, r.scheduled_at
      from public.class_sessions s
      join public.attendance_records r on r.class_session_id = s.id
      where s.id = $1`, [session])).rows;
    expect(rows).toEqual([{
      class_group_id: null,
      individual_student_id: student,
      capacity: 1,
      student_id: student,
      status: 'scheduled',
      scheduled_at: new Date('2099-11-16T07:00:00.000Z'),
    }]);

    const snapshot = (await db.query(`select private.admin_operations_snapshot_for('2099-11-16') as data`)).rows[0].data;
    expect(snapshot.sessions).toEqual([expect.objectContaining({
      student_id: student,
      student_name: '개별학생',
      class_name: '개별수업',
      account_linked: false,
      learning_device: null,
    })]);

    const code = await issueTestCode(db, student, '482913');
    const token = (await db.query(`select public.admin_register_kiosk_device('입구') as token`)).rows[0].token;
    const result = (await db.query(
      `select private.kiosk_attendance_at($1, 'auto', $2, '2099-11-16T06:55:00Z', '198.51.100.7') as result`,
      [token, await testVerifier(code)],
    )).rows[0].result;
    expect(result).toEqual(expect.objectContaining({ result: 'checked_in', status: 'present' }));
  }, 120_000);

  it('rejects an overlapping session for the same student', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const student = (await db.query(`select public.admin_create_student('중복학생', '중2') as id`)).rows[0].id;
    await db.query(`select public.admin_create_individual_class_session($1, '2099-11-16T07:00:00Z', '2099-11-16T09:00:00Z')`, [student]);
    await expect(db.query(
      `select public.admin_create_individual_class_session($1, '2099-11-16T08:30:00Z', '2099-11-16T10:00:00Z')`,
      [student],
    )).rejects.toThrow(/overlapping class session/);
  }, 120_000);

  it('rejects a paused student', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const student = (await db.query(`select public.admin_create_student('휴원학생', '중2') as id`)).rows[0].id;
    await db.query(`update public.students set status='paused' where id=$1`, [student]);
    await expect(db.query(
      `select public.admin_create_individual_class_session($1, '2099-11-16T07:00:00Z', '2099-11-16T09:00:00Z')`,
      [student],
    )).rejects.toThrow(/active student required/);
  }, 120_000);

  it('fails closed when a seventh student would exceed simultaneous capacity', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const students = [];
    for (let index = 1; index <= 7; index += 1) {
      students.push((await db.query(`select public.admin_create_student($1, '중2') as id`, [`정원${index}`])).rows[0].id);
    }
    for (const student of students.slice(0, 6)) {
      await db.query(`select public.admin_create_individual_class_session($1, '2099-11-16T07:00:00Z', '2099-11-16T09:00:00Z')`, [student]);
    }
    await expect(db.query(
      `select public.admin_create_individual_class_session($1, '2099-11-16T07:30:00Z', '2099-11-16T08:30:00Z')`,
      [students[6]],
    )).rejects.toThrow(/schedule capacity exceeded/);
  }, 120_000);

  it('counts six recurring enrollment occupants before allowing a dated individual session', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const course = (await db.query(`insert into public.courses(name) values ('정원과정') returning id`)).rows[0].id;
    const group = (await db.query(`insert into public.class_groups(course_id,name) values ($1,'정원반') returning id`, [course])).rows[0].id;
    for (let index = 1; index <= 6; index += 1) {
      const student = (await db.query(`select public.admin_create_student($1, '중2') as id`, [`정기${index}`])).rows[0].id;
      await db.query(`insert into public.enrollments(student_id,course_id,class_group_id) values ($1,$2,$3)`, [student, course, group]);
    }
    await db.query(`select public.admin_create_class_schedule($1, 1, '16:00', 120, 6, 15, 15, '2099-01-01', null)`, [group]);
    const seventh = (await db.query(`select public.admin_create_student('일회학생', '중2') as id`)).rows[0].id;

    await expect(db.query(
      `select public.admin_create_individual_class_session($1, '2099-11-16T07:30:00Z', '2099-11-16T08:30:00Z')`,
      [seventh],
    )).rejects.toThrow(/schedule capacity exceeded/);
  }, 120_000);

  it('prevents a later recurring enrollment from overlapping an existing individual session', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const student = (await db.query(`select public.admin_create_student('순서학생', '중2') as id`)).rows[0].id;
    await db.query(`select public.admin_create_individual_class_session($1, '2099-11-16T07:30:00Z', '2099-11-16T08:30:00Z')`, [student]);
    const course = (await db.query(`insert into public.courses(name) values ('순서과정') returning id`)).rows[0].id;
    const group = (await db.query(`insert into public.class_groups(course_id,name) values ($1,'순서반') returning id`, [course])).rows[0].id;
    await db.query(`select public.admin_create_class_schedule($1, 1, '16:00', 120, 6, 15, 15, '2099-01-01', null)`, [group]);

    await expect(db.query(
      `insert into public.enrollments(student_id,course_id,class_group_id) values ($1,$2,$3)`,
      [student, course, group],
    )).rejects.toThrow(/individual session overlaps recurring schedule/);
  }, 120_000);

  it('rejects overlap through the legacy group-session writer in either creation order', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const course = (await db.query(`insert into public.courses(name) values ('교차과정') returning id`)).rows[0].id;
    const group = (await db.query(`insert into public.class_groups(course_id,name) values ($1,'교차반') returning id`, [course])).rows[0].id;

    const individualFirst = (await db.query(`select public.admin_create_student('개인먼저', '중2') as id`)).rows[0].id;
    await db.query(`insert into public.enrollments(student_id,course_id,class_group_id) values ($1,$2,$3)`, [individualFirst, course, group]);
    await db.query(`select public.admin_create_individual_class_session($1, '2099-11-16T07:30:00Z', '2099-11-16T08:30:00Z')`, [individualFirst]);
    await expect(db.query(
      `select public.admin_create_class_session($1, '2099-11-16T07:00:00Z', '2099-11-16T09:00:00Z', 6)`,
      [group],
    )).rejects.toThrow(/overlapping class session/);

    await db.query(`delete from public.enrollments where student_id=$1`, [individualFirst]);
    const groupFirst = (await db.query(`select public.admin_create_student('그룹먼저', '중2') as id`)).rows[0].id;
    await db.query(`insert into public.enrollments(student_id,course_id,class_group_id) values ($1,$2,$3)`, [groupFirst, course, group]);
    await db.query(`select public.admin_create_class_session($1, '2099-11-17T07:00:00Z', '2099-11-17T09:00:00Z', 6)`, [group]);
    await expect(db.query(
      `select public.admin_create_individual_class_session($1, '2099-11-17T07:30:00Z', '2099-11-17T08:30:00Z')`,
      [groupFirst],
    )).rejects.toThrow(/overlapping class session/);
  }, 120_000);

  it('exposes the creator only to authenticated admins through the RPC grant', async () => {
    db = await createOpsDb(OPS_MIGRATIONS, { supabaseDefaultPrivileges: true });
    const grants = (await db.query(`
      select grantee, privilege_type
      from information_schema.routine_privileges
      where specific_schema='public'
        and routine_name='admin_create_individual_class_session'
        and grantee in ('anon', 'authenticated', 'service_role')
      order by grantee, privilege_type`)).rows;
    expect(grants).toEqual([{ grantee: 'authenticated', privilege_type: 'EXECUTE' }]);
  }, 120_000);
});