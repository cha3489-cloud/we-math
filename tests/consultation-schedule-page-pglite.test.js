import { afterEach, describe, expect, it } from 'vitest';
import { createOpsDb, asActor, OPS_MIGRATIONS, STUDENT_PROFILE } from './helpers/ops-db.js';
import { canonicalConsultationView, startAvailability, validCandidateSaveEnvelope } from '../src/portal/consultation-schedule-view.js';

// 상담용 시간표 (consultation-only) DB contract: consultation_schedule_view_v1 /
// consultation_save_candidate_v1 on top of the canonical planner occupancy.
const MIGRATION = '20261219000000_consultation_schedule_page_v1.sql';
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let db;
afterEach(async () => { if (db) await db.close(); db = null; });
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];

async function boot() {
  db = await createOpsDb(OPS_MIGRATIONS.includes(MIGRATION) ? OPS_MIGRATIONS : [...OPS_MIGRATIONS, MIGRATION], { supabaseDefaultPrivileges: true });
  await asActor(db);
}
const revisionOf = async (id) => (await one(`select revision from public.admission_inquiries where id=$1`, [id])).revision;
async function transition(id, to, at = null) {
  await db.query(`select public.admin_transition_admission($1,$2,$3,$4,null)`, [id, await revisionOf(id), to, at]);
}
// n: inquiry number; state: the admission state to stop at.
async function inquiry(n = 1, state = 'consult_scheduled', name = `비밀학생${n}`) {
  const id = (await one(`select public.admin_create_admission_inquiry($1,$2,'중2','비밀보호자','0109999${String(n).padStart(4, '0')}','비밀메모') id`, [uuid(n), name])).id;
  if (state === 'new') return id;
  if (state === 'contacted') { await transition(id, 'contacted'); return id; }
  await transition(id, 'consult_scheduled', '2026-12-10T07:00:00Z');
  if (state === 'consult_scheduled') return id;
  await transition(id, 'consulted');
  if (state === 'consulted') return id;
  await transition(id, 'decision_pending');
  return id;
}
const view = async (id) => (await one(`select public.consultation_schedule_view_v1($1) v`, [id])).v;
const basic = [{ weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' }];
const intensive = [{ weekday: 2, start_time: '15:30' }, { weekday: 4, start_time: '19:00' }, { weekday: 6, start_time: '17:00' }];
async function saveCandidate({ request = 100, id, expected = 0, mode = 'basic', slots = basic }) {
  return (await one(`select public.consultation_save_candidate_v1($1,$2,$3,$4,$5::jsonb) v`,
    [uuid(request), id, expected, mode, slots === null ? null : JSON.stringify(slots)])).v;
}
// Operator decision record (existing planner RPC) for another inquiry, to put PII-bearing mix labels in occupancy.
async function operatorDecision({ request, id, status = 'confirmed', slots = basic }) {
  return (await one(`select public.admin_save_schedule_assignment($1,$2,0,'비밀과정','비밀단원','basic',$3,true,$4::jsonb) v`,
    [uuid(request), id, status, JSON.stringify(slots)])).v;
}
const cellOf = (v, weekday, time) => v.cells.find((c) => c.weekday === weekday && c.start_time === time);

describe('consultation view — privacy projection and eligibility', () => {
  it('returns exactly the coarse grid and own candidate with no PII canaries', async () => {
    await boot();
    const target = await inquiry(1, 'consult_scheduled', '대상비밀이름');
    const other = await inquiry(2, 'consulted', '다른비밀이름');
    await operatorDecision({ request: 900, id: other });
    const v = await view(target);
    expect(Object.keys(v).sort()).toEqual(['candidate', 'cells', 'version']);
    expect(v.version).toBe('consultation_schedule_view.v1');
    expect(v.candidate).toBeNull();
    expect(v.cells).toHaveLength(88);
    for (const c of v.cells) {
      expect(Object.keys(c).sort()).toEqual(['availability', 'start_time', 'weekday']);
      expect(['open', 'few', 'full']).toContain(c.availability);
    }
    const serialized = JSON.stringify(v);
    for (const canary of ['비밀', '대상', '다른', '0109999', '중2', other, target, 'confirmed', 'consulting', 'mix', 'label', 'remaining', 'occupied', 'tentative']) {
      expect(serialized).not.toContain(canary);
    }
    expect(cellOf(v, 1, '15:00').availability).toBe('open');
  }, 60_000);

  it('allows consult_scheduled, consulted and decision_pending; denies every other state and unknown ids', async () => {
    await boot();
    for (const [n, state] of [[1, 'consult_scheduled'], [2, 'consulted'], [3, 'decision_pending']]) {
      expect((await view(await inquiry(n, state))).version).toBe('consultation_schedule_view.v1');
    }
    const closed = await inquiry(4, 'consulted');
    await transition(closed, 'closed');
    for (const id of [await inquiry(5, 'new'), await inquiry(6, 'contacted'), closed, uuid(777)]) {
      await expect(view(id)).rejects.toThrow(/consultation target unavailable/);
    }
    await expect(db.query(`select public.consultation_schedule_view_v1(null)`)).rejects.toThrow(/consultation target unavailable/);
  }, 60_000);

  it('is admin-only with least grants, definer search_path and no direct table writes', async () => {
    await boot();
    const id = await inquiry(1);
    for (const actor of [{ uid: STUDENT_PROFILE, admin: false }, { uid: null, admin: false }, { uid: null, admin: true }]) {
      await asActor(db, actor);
      await expect(view(id)).rejects.toThrow(/admin required/);
      await expect(saveCandidate({ id })).rejects.toThrow(/admin required/);
    }
    await asActor(db);
    const grants = await one(`select
      has_function_privilege('anon','public.consultation_schedule_view_v1(uuid)','execute') anon_view,
      has_function_privilege('anon','public.consultation_save_candidate_v1(uuid,uuid,integer,text,jsonb)','execute') anon_save,
      has_function_privilege('service_role','public.consultation_save_candidate_v1(uuid,uuid,integer,text,jsonb)','execute') service_save,
      has_function_privilege('authenticated','public.consultation_schedule_view_v1(uuid)','execute') auth_view,
      has_function_privilege('authenticated','public.consultation_save_candidate_v1(uuid,uuid,integer,text,jsonb)','execute') auth_save,
      has_table_privilege('authenticated','public.schedule_assignments','insert,update,delete,truncate') auth_write,
      has_table_privilege('authenticated','public.schedule_assignment_slots','insert,update,delete,truncate') auth_slot_write,
      has_table_privilege('authenticated','public.schedule_assignment_requests','select,insert,update,delete') auth_requests,
      has_table_privilege('authenticated','public.consultation_candidate_request_bindings','select,insert,update,delete') auth_bindings`);
    expect(grants).toEqual({ anon_view: false, anon_save: false, service_save: false, auth_view: true, auth_save: true, auth_write: false, auth_slot_write: false, auth_requests: false, auth_bindings: false });
    const procs = (await db.query(`select p.proname, p.prosecdef, array_to_string(p.proconfig, ',') cfg,
        has_function_privilege('authenticated', p.oid, 'execute') auth_exec, has_function_privilege('anon', p.oid, 'execute') anon_exec
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where (n.nspname='public' and p.proname like 'consultation\\_%') or (n.nspname='private' and p.proname like 'consultation\\_%')`)).rows;
    expect(procs.length).toBeGreaterThanOrEqual(2);
    for (const p of procs) {
      expect(p.prosecdef, p.proname).toBe(true);
      expect(p.cfg, p.proname).toMatch(/search_path=("")?$/);
      expect(p.anon_exec, p.proname).toBe(false);
      if (p.proname.startsWith('consultation_') && !['consultation_schedule_view_v1', 'consultation_save_candidate_v1'].includes(p.proname)) {
        expect(p.auth_exec, p.proname).toBe(false);
      }
    }
  }, 60_000);
});

describe('consultation save — slot validation and mode/domain boundaries', () => {
  it('rejects malformed, null and duplicate slots and invalid arguments without writing', async () => {
    await boot();
    const id = await inquiry(1);
    const invalid = /invalid consultation candidate/;
    await expect(saveCandidate({ id, slots: null })).rejects.toThrow(invalid);
    await expect(db.query(`select public.consultation_save_candidate_v1($1,$2,0,'basic','null'::jsonb)`, [uuid(1), id])).rejects.toThrow(invalid);
    await expect(saveCandidate({ id, mode: 'weekly' })).rejects.toThrow(invalid);
    await expect(saveCandidate({ id, mode: null })).rejects.toThrow(invalid);
    await expect(saveCandidate({ id, expected: -1 })).rejects.toThrow(invalid);
    await expect(db.query(`select public.consultation_save_candidate_v1(null,$1,0,'basic',$2::jsonb)`, [id, JSON.stringify(basic)])).rejects.toThrow(invalid);
    await expect(db.query(`select public.consultation_save_candidate_v1($1,null,0,'basic',$2::jsonb)`, [uuid(1), JSON.stringify(basic)])).rejects.toThrow(invalid);
    await expect(db.query(`select public.consultation_save_candidate_v1($1,$2,null,'basic',$3::jsonb)`, [uuid(1), id, JSON.stringify(basic)])).rejects.toThrow(invalid);
    for (const slots of [
      {}, 'x', [null, ...basic.slice(1)], [7, ...basic.slice(1)], [[1, '15:00'], ...basic.slice(1)],
      [{ weekday: 1 }, ...basic.slice(1)], [{ start_time: '15:00' }, ...basic.slice(1)],
      [{ weekday: null, start_time: '15:00' }, ...basic.slice(1)], [{ weekday: 1, start_time: null }, ...basic.slice(1)],
      [{ weekday: '1', start_time: '15:00' }, ...basic.slice(1)], [{ weekday: 1.5, start_time: '15:00' }, ...basic.slice(1)],
      [{ weekday: 1, start_time: '15:00:00' }, ...basic.slice(1)], [{ weekday: 1, start_time: '25:00' }, ...basic.slice(1)],
      [{ weekday: 1, start_time: 900 }, ...basic.slice(1)], [{ weekday: 1, start_time: '15:00', end_time: '17:00' }, ...basic.slice(1)],
      [{ weekday: 1, start_time: '15:00', student: 'x' }, ...basic.slice(1)],
    ]) {
      await expect(saveCandidate({ id, slots }), JSON.stringify(slots)).rejects.toThrow(invalid);
    }
    await expect(saveCandidate({ id, slots: [basic[0], { weekday: 1, start_time: '18:00' }, basic[2]] })).rejects.toThrow(/duplicate schedule weekday/);
    await expect(saveCandidate({ id, slots: [] })).rejects.toThrow(/basic mode requires exactly 3 weekdays/);
    await expect(saveCandidate({ id, slots: [...basic, { weekday: 2, start_time: '15:00' }] })).rejects.toThrow(/basic mode requires exactly 3 weekdays/);
    expect((await one(`select count(*)::int n from public.schedule_assignments`)).n).toBe(0);
    expect((await one(`select count(*)::int n from public.schedule_assignment_requests`)).n).toBe(0);
  }, 60_000);

  it('holds basic and intensive to their weekday sets, 30-minute starts and operating windows', async () => {
    await boot();
    const id = await inquiry(1);
    const swap = (slots, index, slot) => slots.map((s, i) => (i === index ? slot : s));
    await expect(saveCandidate({ id, slots: swap(basic, 2, { weekday: 6, start_time: '11:00' }) })).rejects.toThrow(/basic mode requires exactly 3 weekdays/);
    await expect(saveCandidate({ id, mode: 'intensive', slots: basic })).rejects.toThrow(/intensive mode requires 2 weekdays and Saturday/);
    await expect(saveCandidate({ id, mode: 'intensive', slots: [...intensive.slice(0, 2), { weekday: 5, start_time: '15:00' }] })).rejects.toThrow(/intensive mode requires 2 weekdays and Saturday/);
    await expect(saveCandidate({ id, slots: swap(basic, 0, { weekday: 1, start_time: '15:15' }) })).rejects.toThrow(/30-minute starts required/);
    await expect(saveCandidate({ id, slots: swap(basic, 0, { weekday: 1, start_time: '14:30' }) })).rejects.toThrow(/slot outside operating hours/);
    await expect(saveCandidate({ id, slots: swap(basic, 2, { weekday: 5, start_time: '20:30' }) })).rejects.toThrow(/slot outside operating hours/);
    await expect(saveCandidate({ id, mode: 'intensive', slots: swap(intensive, 2, { weekday: 6, start_time: '10:30' }) })).rejects.toThrow(/slot outside operating hours/);
    await expect(saveCandidate({ id, mode: 'intensive', slots: swap(intensive, 2, { weekday: 6, start_time: '17:30' }) })).rejects.toThrow(/slot outside operating hours/);
    expect((await one(`select count(*)::int n from public.schedule_assignments`)).n).toBe(0);
    // Boundaries that fit exactly: weekday 20:00→22:00, Saturday 17:00→20:00 (180 minutes).
    const saved = await saveCandidate({ request: 1, id, mode: 'intensive', slots: intensive });
    expect(saved).toEqual({ version: 'consultation_schedule_view.v1', result: 'saved', candidate: {
      revision: 1, mode: 'intensive', editable: true, counted: true, slots: [
        { weekday: 2, start_time: '15:30', end_time: '17:30' }, { weekday: 4, start_time: '19:00', end_time: '21:00' },
        { weekday: 6, start_time: '17:00', end_time: '20:00' }] } });
    const next = await saveCandidate({ request: 2, id, expected: 1, slots: basic });
    expect(next.candidate).toEqual({ revision: 2, mode: 'basic', editable: true, counted: true, slots: [
      { weekday: 1, start_time: '15:00', end_time: '17:00' }, { weekday: 3, start_time: '17:30', end_time: '19:30' },
      { weekday: 5, start_time: '20:00', end_time: '22:00' }] });
    expect((await view(id)).candidate).toEqual(next.candidate);
    const row = await one(`select status, mix_reviewed, course_title, unit_title from public.schedule_assignments where inquiry_id=$1`, [id]);
    expect(row).toEqual({ status: 'consulting', mix_reviewed: false, course_title: '상담 후보', unit_title: '상담 후 결정' });
  }, 60_000);
});

describe('consultation save — canonical capacity, own-candidate exclusion, CAS and idempotency', () => {
  it('fails closed at six concurrent seats and never counts the target against itself', async () => {
    await boot();
    const ids = [];
    for (let n = 1; n <= 7; n += 1) ids.push(await inquiry(n, n === 1 ? 'consulted' : 'consult_scheduled'));
    // One operator-confirmed decision plus consultation candidates share the same canonical source.
    await operatorDecision({ request: 900, id: ids[0] });
    const levels = [];
    for (let n = 1; n < 6; n += 1) {
      levels.push(cellOf(await view(ids[6]), 1, '15:00').availability);
      await saveCandidate({ request: 100 + n, id: ids[n] });
    }
    // 1..5 occupied seen from the 7th inquiry: open, open, few(4), few(5)... and full at 6.
    expect(levels).toEqual(['open', 'open', 'open', 'few', 'few']);
    const outsider = await view(ids[6]);
    expect(cellOf(outsider, 1, '15:00').availability).toBe('full');
    expect(cellOf(outsider, 1, '16:30').availability).toBe('full');
    expect(cellOf(outsider, 1, '17:00').availability).toBe('open');
    const before = (await one(`select count(*)::int a, (select count(*)::int from public.schedule_assignment_requests) r from public.schedule_assignments`));
    await expect(saveCandidate({ request: 200, id: ids[6] })).rejects.toThrow(/schedule capacity exceeded/);
    // Overlap is interval-based: a 16:30 start still overlaps the 15:00–17:00 seats.
    await expect(saveCandidate({ request: 201, id: ids[6], slots: [{ weekday: 1, start_time: '16:30' }, ...basic.slice(1)] })).rejects.toThrow(/schedule capacity exceeded/);
    expect(await one(`select count(*)::int a, (select count(*)::int from public.schedule_assignment_requests) r from public.schedule_assignments`)).toEqual(before);
    // The sixth seat holder sees 5 others (few), not its own seat, and may re-save the same slots.
    const own = await view(ids[5]);
    expect(cellOf(own, 1, '15:00').availability).toBe('few');
    expect(own.candidate).toMatchObject({ revision: 1, counted: true, editable: true });
    expect((await saveCandidate({ request: 202, id: ids[5], expected: 1, slots: [{ weekday: 1, start_time: '15:00' }, basic[1], { weekday: 5, start_time: '15:00' }] })).candidate.revision).toBe(2);
    // Moving one seat away frees the cell for the 7th inquiry; the server rechecks on save.
    await saveCandidate({ request: 203, id: ids[5], expected: 2, slots: [{ weekday: 1, start_time: '18:00' }, { weekday: 3, start_time: '15:00' }, { weekday: 5, start_time: '15:00' }] });
    expect(cellOf(await view(ids[6]), 1, '15:00').availability).toBe('few');
    expect((await saveCandidate({ request: 204, id: ids[6] })).result).toBe('saved');
  }, 90_000);

  it('uses revision CAS and payload-bound request idempotency', async () => {
    await boot();
    const id = await inquiry(1);
    const first = await saveCandidate({ request: 1, id });
    // Same request id + same payload replays from current canonical truth, not stored response JSON.
    expect(await saveCandidate({ request: 1, id })).toEqual(first);
    await db.query(`update public.schedule_assignment_requests set response='{"poisoned":true}'::jsonb where request_id=$1`, [uuid(1)]);
    expect(await saveCandidate({ request: 1, id })).toEqual(first);
    expect((await view(id)).candidate.revision).toBe(1);
    await expect(saveCandidate({ request: 1, id, slots: intensive, mode: 'intensive' })).rejects.toThrow(/consultation request conflict/);
    await expect(saveCandidate({ request: 1, id, expected: 1 })).rejects.toThrow(/consultation request conflict/);
    // Stale or invented revisions are rejected without writing.
    await expect(saveCandidate({ request: 2, id, expected: 0 })).rejects.toThrow(/consultation candidate changed/);
    await expect(saveCandidate({ request: 3, id, expected: 9 })).rejects.toThrow(/consultation candidate changed/);
    const fresh = await inquiry(2);
    await expect(saveCandidate({ request: 4, id: fresh, expected: 1 })).rejects.toThrow(/consultation candidate changed/);
    // A request id already used by the operator planner is a different payload, never a replay.
    const other = await inquiry(3, 'consulted');
    await operatorDecision({ request: 5, id: other, slots: [{ weekday: 2, start_time: '15:00' }, { weekday: 4, start_time: '15:00' }, { weekday: 5, start_time: '15:00' }] });
    await expect(saveCandidate({ request: 5, id: other })).rejects.toThrow(/consultation request conflict/);
    expect((await one(`select count(*)::int n from public.schedule_assignment_requests`)).n).toBe(2);
    expect((await view(id)).candidate.revision).toBe(1);
  }, 60_000);

  it('binds a replay to the original assignment identity and rejects a same-revision replacement', async () => {
    await boot();
    const id = await inquiry(1);
    await saveCandidate({ request: 1, id });
    const oldId = (await one(`select id from public.schedule_assignments where inquiry_id=$1`, [id])).id;
    const replacement = uuid(888);
    // Simulate out-of-band canonical replacement while preserving inquiry/status/revision. Replica mode
    // is test-only so the adversarial fixture can bypass the request-binding FK deliberately.
    await db.exec(`set session_replication_role=replica`);
    try {
      await db.query(`delete from public.schedule_assignment_slots where assignment_id=$1`, [oldId]);
      await db.query(`delete from public.schedule_assignments where id=$1`, [oldId]);
      await db.query(`insert into public.schedule_assignments(id,inquiry_id,course_title,unit_title,mode,status,mix_reviewed,revision,created_by,updated_by)
        values($1,$2,'교체','교체','basic','consulting',false,1,auth.uid(),auth.uid())`, [replacement, id]);
      await db.query(`insert into public.schedule_assignment_slots(assignment_id,weekday,start_time,end_time) values
        ($1,2,'15:00','17:00'),($1,3,'15:00','17:00'),($1,4,'15:00','17:00')`, [replacement]);
    } finally { await db.exec(`set session_replication_role=origin`); }
    await expect(saveCandidate({ request: 1, id })).rejects.toThrow(/consultation candidate changed/);
    expect((await view(id)).candidate.slots.map((s) => s.weekday)).toEqual([2, 3, 4]);
  }, 60_000);

  it('shows operator decisions read-only and refuses to overwrite them', async () => {
    await boot();
    const id = await inquiry(1, 'decision_pending');
    await operatorDecision({ request: 1, id, status: 'trial' });
    const v = await view(id);
    expect(v.candidate).toMatchObject({ revision: 1, editable: false, counted: true });
    expect(cellOf(v, 1, '15:00').availability).toBe('open');
    await expect(saveCandidate({ request: 2, id, expected: 1 })).rejects.toThrow(/candidate not editable/);
    expect((await one(`select status, revision from public.schedule_assignments where inquiry_id=$1`, [id]))).toEqual({ status: 'trial', revision: 1 });
  }, 60_000);
});

const plannerCell = async (weekday, time) => (await one(`select public.admin_schedule_planner() v`)).v.occupancy
  .find((c) => c.weekday === weekday && c.start_time === time);
const operational = () => one(`select
  (select count(*)::int from public.students) students, (select count(*)::int from public.guardians) guardians,
  (select count(*)::int from public.enrollments) enrollments, (select count(*)::int from public.class_groups) class_groups,
  (select count(*)::int from public.class_schedules) class_schedules, (select count(*)::int from public.courses) courses,
  (select count(*)::int from public.individual_recurring_schedules) recurring, (select count(*)::int from public.class_sessions) sessions,
  (select count(*)::int from public.attendance_records) attendance`);

describe('consultation candidate lifecycle', () => {
  it('releases a live candidate transactionally when the inquiry is closed or the consultation is cancelled', async () => {
    await boot();
    const closed = await inquiry(1, 'decision_pending');
    const cancelled = await inquiry(2, 'consult_scheduled');
    await saveCandidate({ request: 1, id: closed });
    await saveCandidate({ request: 2, id: cancelled, slots: [{ weekday: 1, start_time: '15:00' }, { weekday: 2, start_time: '15:00' }, { weekday: 4, start_time: '15:00' }] });
    expect(await plannerCell(1, '15:00')).toMatchObject({ tentative: 2 });
    await transition(closed, 'closed');
    expect(await plannerCell(1, '15:00')).toMatchObject({ tentative: 1 });
    await transition(cancelled, 'contacted');
    expect(await plannerCell(1, '15:00')).toMatchObject({ tentative: 0, remaining: 6 });
    const rows = (await db.query(`select status, revision from public.schedule_assignments order by inquiry_id`)).rows;
    expect(rows).toEqual([{ status: 'ended', revision: 2 }, { status: 'ended', revision: 2 }]);
    // A failed transition (stale revision) leaves the candidate counted: the release is part of it.
    const live = await inquiry(3, 'consulted');
    await saveCandidate({ request: 3, id: live });
    await expect(db.query(`select public.admin_transition_admission($1,$2,'closed',null,null)`, [live, 1])).rejects.toThrow(/admission state changed/);
    expect(await plannerCell(1, '15:00')).toMatchObject({ tentative: 1 });
    // Operator trial/confirmed decisions are released on close as well (no ghost occupancy).
    const decided = await inquiry(4, 'consulted');
    await operatorDecision({ request: 4, id: decided, slots: [{ weekday: 2, start_time: '18:00' }, { weekday: 3, start_time: '18:00' }, { weekday: 4, start_time: '18:00' }] });
    await transition(decided, 'closed');
    expect(await plannerCell(2, '18:00')).toMatchObject({ confirmed: 0, tentative: 0 });
    // A closed inquiry cannot be targeted any more.
    await expect(view(closed)).rejects.toThrow(/consultation target unavailable/);
    // Even an identical old request must not replay a stale "saved" envelope after release.
    await expect(saveCandidate({ request: 1, id: closed })).rejects.toThrow(/consultation target unavailable/);
    await expect(saveCandidate({ request: 5, id: closed, expected: 2 })).rejects.toThrow(/consultation target unavailable/);
  }, 90_000);

  it('lets a rescheduled consultation create a fresh candidate from the released one, safely', async () => {
    await boot();
    const id = await inquiry(1, 'consult_scheduled');
    await saveCandidate({ request: 1, id });
    await transition(id, 'contacted');
    await transition(id, 'consult_scheduled', '2026-12-12T07:00:00Z');
    const v = await view(id);
    expect(v.candidate).toMatchObject({ revision: 2, editable: true, counted: false });
    expect(cellOf(v, 1, '15:00').availability).toBe('open');
    // A pre-release request cannot replay a stale "saved" response over the newer released revision.
    await expect(saveCandidate({ request: 1, id })).rejects.toThrow(/consultation candidate changed/);
    expect(await plannerCell(1, '15:00')).toMatchObject({ tentative: 0 });
    await expect(saveCandidate({ request: 2, id, expected: 1 })).rejects.toThrow(/consultation candidate changed/);
    const fresh = await saveCandidate({ request: 3, id, expected: 2, mode: 'intensive', slots: intensive });
    expect(fresh.candidate).toMatchObject({ revision: 3, mode: 'intensive', editable: true, counted: true });
    expect(await plannerCell(2, '15:30')).toMatchObject({ tentative: 1 });
    expect(await plannerCell(1, '15:00')).toMatchObject({ tentative: 0 });
  }, 60_000);

  it('never creates or changes students, guardians, enrollments, class groups, recurring schedules, sessions or attendance', async () => {
    await boot();
    const id = await inquiry(1, 'consulted');
    const before = await operational();
    await view(id);
    await saveCandidate({ request: 1, id });
    await saveCandidate({ request: 2, id, expected: 1, mode: 'intensive', slots: intensive });
    await transition(id, 'decision_pending');
    await transition(id, 'closed');
    expect(await operational()).toEqual(before);
    const inquiryRow = await one(`select converted_student_id, converted_enrollment_id from public.admission_inquiries where id=$1`, [id]);
    expect(inquiryRow).toEqual({ converted_student_id: null, converted_enrollment_id: null });
  }, 60_000);

  it('does not block the legacy admission conversion; the converted inquiry stops counting', async () => {
    await boot();
    const course = (await one(`insert into public.courses (name) values ('과정') returning id`)).id;
    const group = (await one(`insert into public.class_groups (course_id, name) values ($1, '반') returning id`, [course])).id;
    const schedule = (await one(`select public.admin_create_class_schedule($1, 6, '11:00', 90, 2, 10, 15, '2026-01-01', null) as id`, [group])).id;
    const id = await inquiry(1, 'decision_pending');
    await saveCandidate({ request: 1, id });
    await db.query(`select public.admin_set_admission_choices($1,$2,$3,null)`, [id, await revisionOf(id), schedule]);
    const converted = (await one(`select public.admin_convert_admission($1,$2,1,null,'2026-12-14') v`, [id, await revisionOf(id)])).v;
    expect(converted.student_id).toEqual(expect.any(String));
    expect(await plannerCell(1, '15:00')).toMatchObject({ tentative: 0 });
    await expect(view(id)).rejects.toThrow(/consultation target unavailable/);
  }, 60_000);

  it('keeps an immutable, PII-free slot audit of every candidate change', async () => {
    await boot();
    const id = await inquiry(1);
    await saveCandidate({ request: 1, id });
    await saveCandidate({ request: 2, id, expected: 1, mode: 'intensive', slots: intensive });
    const assignment = (await one(`select id from public.schedule_assignments where inquiry_id=$1`, [id])).id;
    const rows = (await db.query(`select assignment_id, action, weekday, to_char(start_time,'HH24:MI') s, to_char(end_time,'HH24:MI') e, actor_id
      from public.schedule_assignment_slot_audit order by id`)).rows;
    expect(rows.map((r) => [r.action, r.weekday, r.s, r.e])).toEqual([
      ['INSERT', 1, '15:00', '17:00'], ['INSERT', 3, '17:30', '19:30'], ['INSERT', 5, '20:00', '22:00'],
      ['DELETE', 1, '15:00', '17:00'], ['DELETE', 3, '17:30', '19:30'], ['DELETE', 5, '20:00', '22:00'],
      ['INSERT', 2, '15:30', '17:30'], ['INSERT', 4, '19:00', '21:00'], ['INSERT', 6, '17:00', '20:00'],
    ]);
    expect(rows.every((r) => r.assignment_id === assignment && r.actor_id)).toBe(true);
    const columns = (await db.query(`select column_name from information_schema.columns where table_schema='public' and table_name='schedule_assignment_slot_audit' order by ordinal_position`)).rows.map((r) => r.column_name);
    expect(columns).toEqual(['id', 'assignment_id', 'action', 'weekday', 'start_time', 'end_time', 'actor_id', 'occurred_at']);
    await expect(db.query(`update public.schedule_assignment_slot_audit set weekday=2`)).rejects.toThrow(/audit rows are immutable/);
    await expect(db.query(`delete from public.schedule_assignment_slot_audit`)).rejects.toThrow(/audit rows are immutable/);
    const grants = await one(`select has_table_privilege('authenticated','public.schedule_assignment_slot_audit','insert,update,delete,truncate') w,
      has_table_privilege('anon','public.schedule_assignment_slot_audit','select') anon_read,
      (select relrowsecurity from pg_class where oid='public.schedule_assignment_slot_audit'::regclass) rls`);
    expect(grants).toEqual({ w: false, anon_read: false, rls: true });
  }, 60_000);
});

describe('database ↔ consultation page contract agreement', () => {
  it('the real view and save envelope pass the exact client validators', async () => {
    await boot();
    const id = await inquiry(1);
    const empty = canonicalConsultationView(await view(id));
    expect(empty).not.toBeNull();
    expect(empty.cells.size).toBe(88);
    expect(startAvailability(empty, 1, '15:00')).toBe('open');
    const intent = { expected: 0, mode: 'intensive', slots: intensive };
    expect(validCandidateSaveEnvelope(await saveCandidate({ request: 1, id, mode: 'intensive', slots: intensive }), intent)).toBe(true);
    // The same-request replay is the same proven envelope.
    expect(validCandidateSaveEnvelope(await saveCandidate({ request: 1, id, mode: 'intensive', slots: intensive }), intent)).toBe(true);
    const after = canonicalConsultationView(await view(id));
    expect(after.candidate).toMatchObject({ revision: 1, mode: 'intensive', counted: true, editable: true });
    expect(validCandidateSaveEnvelope(await saveCandidate({ request: 2, id, expected: 1, slots: basic }), { ...intent, expected: 1 })).toBe(false);
  }, 60_000);
});

describe('operator planner entry', () => {
  it('lists consult_scheduled inquiries and lets the operator planner save them', async () => {
    await boot();
    const scheduled = await inquiry(1, 'consult_scheduled');
    const consulted = await inquiry(2, 'consulted');
    await inquiry(3, 'contacted');
    const planner = (await one(`select public.admin_schedule_planner() v`)).v;
    expect(planner.inquiries.map((i) => [i.id, i.state]).sort()).toEqual([[scheduled, 'consult_scheduled'], [consulted, 'consulted']].sort());
    // Operator planner accepts a scheduled/just-held consultation (registered-students release).
    expect((await operatorDecision({ request: 1, id: scheduled })).result).toBe('saved');
    // A page candidate shows in the planner as an unreviewed consulting record.
    const other = await inquiry(4, 'consult_scheduled');
    await saveCandidate({ request: 2, id: other });
    const after = (await one(`select public.admin_schedule_planner() v`)).v;
    expect(after.assignments.find((a) => a.inquiry_id === other)).toMatchObject({ status: 'consulting', mix_reviewed: false, revision: 1 });
    // The operator planner still requires mix review for counted decisions.
    await expect(db.query(`select public.admin_save_schedule_assignment($1,$2,0,'과정','단원','basic','trial',false,$3::jsonb)`,
      [uuid(3), consulted, JSON.stringify(basic)])).rejects.toThrow(/course mix review required/);
  }, 60_000);
});
