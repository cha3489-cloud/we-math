import { afterEach, describe, expect, it } from 'vitest';
import { createOpsDb, asActor, OPS_MIGRATIONS, STUDENT_PROFILE } from './helpers/ops-db.js';

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const slots = [{ weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' }];
let db;
afterEach(async () => { if (db) await db.close(); db = null; });
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];

async function boot() {
  db = await createOpsDb(OPS_MIGRATIONS, { supabaseDefaultPrivileges: true });
  await asActor(db);
}
async function consulted(n = 1, name = '상담생') {
  const id = (await one(`select public.admin_create_admission_inquiry($1,$2,'중2','보호자','01011110000','') id`, [uuid(n), name])).id;
  let revision = (await one(`select revision from public.admission_inquiries where id=$1`, [id])).revision;
  await db.query(`select public.admin_transition_admission($1,$2,'consult_scheduled','2026-12-10T07:00:00Z',null)`, [id, revision]);
  revision = (await one(`select revision from public.admission_inquiries where id=$1`, [id])).revision;
  await db.query(`select public.admin_transition_admission($1,$2,'consulted',null,null)`, [id, revision]);
  return id;
}
async function candidate(id, { request = 50, mode = 'basic', status = 'confirmed', list = slots } = {}) {
  return (await one(`select public.admin_save_schedule_assignment($1,$2,0,'중2 수학','함수',$3,$4,true,$5::jsonb) v`,
    [uuid(request), id, mode, status, JSON.stringify(list)])).v;
}
const revisionOf = async (id) => (await one(`select revision from public.admission_inquiries where id=$1`, [id])).revision;
const assignmentRevision = async (id) => (await one(`select revision from public.schedule_assignments where inquiry_id=$1`, [id]))?.revision ?? 1;
const today = async () => (await one(`select private.kst_today()::text d`)).d;
const register = async (request, id, revision, { on, assignment, confirm = false } = {}) => one(
  `select public.admin_register_inquiry_individual($1,$2,$3,$4,$5,$6::date) v`,
  [uuid(request), id, revision, assignment ?? (await assignmentRevision(id)), confirm, on ?? (await today())]);
const counts = async () => (await one(`select (select count(*) from public.students)::int students,
  (select count(*) from public.individual_recurring_schedules where active)::int schedules,
  (select count(*) from public.enrollments)::int enrollments`));
const mon1500 = async () => (await one(`select private.schedule_occupancy_json() v`)).v.find((c) => c.weekday === 1 && c.start_time === '15:00');

describe('register a consulted inquiry as an individual student', () => {
  it('registers exactly the candidate the admin confirmed and rejects a candidate edited since review', async () => {
    await boot();
    const id = await consulted();
    await candidate(id);
    const reviewed = await assignmentRevision(id);
    await db.query(`select public.admin_save_schedule_assignment($1,$2,$3,'중2 수학','함수','basic','confirmed',true,$4::jsonb)`,
      [uuid(60), id, reviewed, JSON.stringify([{ weekday: 2, start_time: '16:00' }, { weekday: 4, start_time: '16:00' }, { weekday: 5, start_time: '16:00' }])]);
    const before = await counts();
    await expect(register(1, id, await revisionOf(id), { assignment: reviewed })).rejects.toThrow(/schedule assignment changed/);
    expect(await counts()).toEqual(before);
    expect((await register(2, id, await revisionOf(id), { assignment: reviewed + 1 })).v.result).toBe('registered');
  }, 60_000);

  it('requires an explicit confirmation when the guardian phone already belongs to a student, and never copies the inquiry note', async () => {
    await boot();
    await one(`select public.admin_create_student('형','고1','','active',false,'보호자','01011110000',null,'') id`);
    const id = await consulted();
    await db.query(`update public.admission_inquiries set note='상담 메모 비공개' where id=$1`, [id]);
    await candidate(id);
    const before = await counts();
    await expect(register(1, id, await revisionOf(id))).rejects.toThrow(/possible duplicate student/);
    expect(await counts()).toEqual(before);
    const { v } = await register(1, id, await revisionOf(id), { confirm: true });
    expect((await one(`select note from public.students where id=$1`, [v.student_id])).note).toBe('');
    expect(JSON.stringify(v)).not.toContain('비공개');
  }, 60_000);

  it('never lets a used request id register a different inquiry, and bounds the registration date', async () => {
    await boot();
    const a = await consulted(1, '가학생');
    const b = await consulted(2, '나학생');
    await candidate(a, { request: 50 });
    await candidate(b, { request: 51, list: [{ weekday: 1, start_time: '16:00' }, { weekday: 3, start_time: '16:00' }, { weekday: 5, start_time: '16:00' }] });
    await expect(register(9, a, await revisionOf(a), { on: '2099-01-01' })).rejects.toThrow(/invalid registration date/);
    await expect(register(9, a, await revisionOf(a), { on: '2020-01-01' })).rejects.toThrow(/invalid registration date/);
    await register(9, a, await revisionOf(a));
    const before = await counts();
    await expect(register(9, b, await revisionOf(b))).rejects.toThrow(/admission request conflict/);
    expect(await counts()).toEqual(before);
    expect((await one(`select state from public.admission_inquiries where id=$1`, [b])).state).toBe('consulted');
  }, 60_000);

  it('creates student, guardian and recurring schedule from the candidate and closes the inquiry without double counting', async () => {
    await boot();
    const id = await consulted();
    await candidate(id);
    expect(await mon1500()).toMatchObject({ confirmed: 1, tentative: 0 });
    const { v } = await register(1, id, await revisionOf(id));
    expect(v.result).toBe('registered');
    const student = await one(`select s.name,s.grade,s.status,g.name guardian,g.phone from public.students s join public.guardians g on g.student_id=s.id where s.id=$1`, [v.student_id]);
    expect(student).toMatchObject({ name: '상담생', grade: '중2', status: 'active', guardian: '보호자', phone: '01011110000' });
    const schedule = await one(`select s.mode,s.effective_from::text from_date,(select count(*)::int from public.individual_recurring_schedule_slots where schedule_id=s.id) n,
      (select string_agg(weekday||'@'||to_char(start_time,'HH24:MI'),',' order by weekday) from public.individual_recurring_schedule_slots where schedule_id=s.id) times
      from public.individual_recurring_schedules s where s.student_id=$1 and s.active`, [v.student_id]);
    expect(schedule).toEqual({ mode: 'basic', from_date: await today(), n: 3, times: '1@15:00,3@17:30,5@20:00' });
    const inquiry = await one(`select state,converted_student_id,converted_enrollment_id from public.admission_inquiries where id=$1`, [id]);
    expect(inquiry).toEqual({ state: 'enrolled', converted_student_id: v.student_id, converted_enrollment_id: null });
    expect((await one(`select status from public.schedule_assignments where inquiry_id=$1`, [id])).status).toBe('ended');
    // one student, one seat
    expect(await mon1500()).toMatchObject({ confirmed: 1, tentative: 0 });
    const planner = (await one(`select public.admin_schedule_planner() v`)).v;
    expect(planner.inquiries.map((i) => i.id)).not.toContain(id);
    expect(planner.students.map((s) => s.id)).toContain(v.student_id);
  }, 60_000);

  it('keeps the intensive mode and the Saturday 180 minute slot', async () => {
    await boot();
    const id = await consulted();
    const list = [{ weekday: 2, start_time: '15:30' }, { weekday: 4, start_time: '19:00' }, { weekday: 6, start_time: '11:00' }];
    await candidate(id, { mode: 'intensive', list });
    const { v } = await register(1, id, await revisionOf(id));
    const rows = (await db.query(`select weekday,duration_minutes from public.individual_recurring_schedule_slots sl join public.individual_recurring_schedules s on s.id=sl.schedule_id where s.student_id=$1 order by weekday`, [v.student_id])).rows;
    expect(rows).toEqual([{ weekday: 2, duration_minutes: 120 }, { weekday: 4, duration_minutes: 120 }, { weekday: 6, duration_minutes: 180 }]);
  }, 60_000);

  it('replays the same request without creating a second student', async () => {
    await boot();
    const id = await consulted();
    await candidate(id);
    const revision = await revisionOf(id);
    const first = (await register(1, id, revision)).v;
    const before = await counts();
    const again = (await register(1, id, revision)).v;
    expect(again.result).toBe('already_registered');
    expect(again.student_id).toBe(first.student_id);
    expect(await counts()).toEqual(before);
    await expect(register(2, id, await revisionOf(id))).rejects.toThrow(/admission state changed|admission not ready/);
  }, 60_000);

  it('rejects without any write when there is no learning-time candidate, a stale revision, or the wrong state', async () => {
    await boot();
    const none = await consulted(1, '후보없음');
    const before = await counts();
    await expect(register(1, none, await revisionOf(none))).rejects.toThrow(/learning time assignment required/);
    const stale = await consulted(2, '오래된');
    await candidate(stale, { request: 51 });
    await expect(register(2, stale, 999)).rejects.toThrow(/admission state changed/);
    const fresh = (await one(`select public.admin_create_admission_inquiry($1,'접수만','중1','보호자','01022220000','') id`, [uuid(3)])).id;
    await expect(register(3, fresh, await revisionOf(fresh))).rejects.toThrow(/admission not ready/);
    expect(await counts()).toEqual(before);
    expect((await one(`select status from public.schedule_assignments where inquiry_id=$1`, [stale])).status).toBe('confirmed');
  }, 60_000);

  it('ignores a paused or ended candidate', async () => {
    await boot();
    const id = await consulted();
    await candidate(id, { status: 'paused' });
    await expect(register(1, id, await revisionOf(id))).rejects.toThrow(/learning time assignment required/);
  }, 60_000);

  it('still registers when the candidate slot already has five other students (the candidate seat is released first)', async () => {
    await boot();
    for (let n = 0; n < 5; n += 1) {
      const sid = (await one(`select public.admin_create_student($1,'중2','','active',false,'','',null,'') id`, [`재원${n}`])).id;
      await db.query(`select public.admin_save_individual_recurring_schedule($1,$2,0,'basic','2026-12-01',null,$3::jsonb)`, [uuid(100 + n), sid, JSON.stringify(slots)]);
    }
    const id = await consulted();
    await candidate(id);
    const { v } = await register(1, id, await revisionOf(id));
    expect(v.result).toBe('registered');
    expect((await mon1500()).confirmed).toBe(6);
  }, 90_000);

  it('rolls everything back when the slot is already full of other students', async () => {
    await boot();
    for (let n = 0; n < 6; n += 1) {
      const sid = (await one(`select public.admin_create_student($1,'중2','','active',false,'','',null,'') id`, [`재원${n}`])).id;
      await db.query(`select public.admin_save_individual_recurring_schedule($1,$2,0,'basic','2026-12-01',null,$3::jsonb)`, [uuid(100 + n), sid, JSON.stringify(slots)]);
    }
    const id = await consulted();
    const before = await counts();
    await expect(candidate(id)).rejects.toThrow(/schedule capacity exceeded/);
    expect(await counts()).toEqual(before);
  }, 90_000);

  it('is admin-only and has no direct privileges for anon', async () => {
    await boot();
    const id = await consulted();
    await candidate(id);
    for (const actor of [{ uid: STUDENT_PROFILE, admin: false }, { uid: null, admin: false }]) {
      await asActor(db, actor);
      await expect(db.query(`select public.admin_register_inquiry_individual($1,$2,1,1,false,null)`, [uuid(1), id])).rejects.toThrow(/admin required/);
    }
    await asActor(db);
    const grants = await one(`select has_function_privilege('anon','public.admin_register_inquiry_individual(uuid,uuid,integer,integer,boolean,date)','execute') anon,
      has_function_privilege('authenticated','public.admin_register_inquiry_individual(uuid,uuid,integer,integer,boolean,date)','execute') auth`);
    expect(grants).toEqual({ anon: false, auth: true });
    const def = (await one(`select pg_get_functiondef('public.admin_register_inquiry_individual(uuid,uuid,integer,integer,boolean,date)'::regprocedure) d`)).d;
    expect(def).toMatch(/search_path/);
    expect(def).toMatch(/SECURITY DEFINER/i);
  }, 60_000);

  it('does not weaken the legacy class enrollment conversion', async () => {
    await boot();
    const id = await consulted();
    await expect(db.query(`select public.admin_convert_admission($1,$2,1,null,'2026-12-18')`, [id, await revisionOf(id)])).rejects.toThrow(/schedule choice required/);
    const constraint = (await db.query(`select pg_get_constraintdef(oid) d from pg_constraint where conrelid='public.admission_inquiries'::regclass and contype='c'`)).rows.map((r) => r.d);
    // enrolled still requires a student; an enrollment is required only for the class path
    expect(constraint.some((d) => /converted_student_id IS NOT NULL/i.test(d) && /enrolled/.test(d))).toBe(true);
  }, 60_000);
});
