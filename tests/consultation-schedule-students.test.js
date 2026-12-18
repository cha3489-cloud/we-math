import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { createOpsDb, asActor, OPS_MIGRATIONS } from './helpers/ops-db.js';
import { bindConsultationScheduleAdmin } from '../src/portal/consultation-schedule-admin.js';
import { canonicalPlanner } from '../src/portal/consultation-schedule.js';
import { occupancyGrid } from './helpers/schedule-occupancy-grid.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const start = html.indexOf('<section id=consultationScheduleSection');
const sectionHtml = html.slice(start, html.indexOf('<!-- /consultationScheduleSection -->', start));
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const S1 = '40000000-0000-4000-8000-000000000001';
const S2 = '40000000-0000-4000-8000-000000000002';
const I1 = '10000000-0000-4000-8000-000000000001';
const SCHED = '50000000-0000-4000-8000-000000000001';

const schedule = (revision = 1, slots = [[1, '15:00'], [3, '17:00'], [5, '20:00']], mode = 'basic') => ({
  id: SCHED, student_id: S1, mode, effective_from: '2026-12-01', effective_to: null, active: true, revision,
  slots: slots.map(([weekday, start_time]) => ({ weekday, start_time, duration_minutes: mode === 'intensive' && weekday === 6 ? 180 : 120 })),
});
const payload = (students) => ({
  capacity: 6,
  inquiries: [{ id: I1, student_name: '상담생', grade: '중2', state: 'consult_scheduled' }],
  students: students ?? [
    { id: S1, name: '재원생', grade: '중3', schedule: schedule() },
    { id: S2, name: '새재원생', grade: '고1', schedule: null },
  ],
  assignments: [],
  occupancy: occupancyGrid([[1, '15:00', 1, 0, []]]),
});

function setup(responses) {
  const dom = new JSDOM(`<main>${sectionHtml}</main>`);
  const d = dom.window.document;
  const calls = [];
  const client = { rpc: vi.fn(async (fn, args) => {
    calls.push([fn, args]);
    const next = responses.length > 1 ? responses.shift() : responses[0];
    return typeof next === 'function' ? next(fn, args, calls) : next;
  }) };
  const controller = bindConsultationScheduleAdmin(d, { client, newRequestId: () => uuid(777) });
  return { d, calls, controller };
}
const chip = (d, id) => d.querySelector(`#scheduleStudentChips [data-inquiry-id="${id}"]`);
const cellButton = (d, weekday, time) => d.querySelector(`#scheduleWeeklyBody td[data-weekday="${weekday}"][data-time="${time}"] button`);
const submit = (d) => d.getElementById('scheduleAssignmentForm').dispatchEvent(new d.defaultView.Event('submit', { bubbles: true, cancelable: true }));

describe('planner lists registered students next to consultation students', () => {
  it('shows both groups and keeps a student schedule as the editable draft', async () => {
    const ctx = setup([{ data: payload() }]);
    await ctx.controller.refresh();
    const labels = [...ctx.d.querySelectorAll('#scheduleStudentChips [data-inquiry-id]')].map((c) => c.textContent);
    expect(labels).toEqual(['상담생중2 · 상담 예약', '재원생중3 · 재원생 · 시간표 있음', '새재원생고1 · 재원생 · 시간표 없음']);
    chip(ctx.d, `student:${S1}`).click();
    expect([...ctx.d.querySelectorAll('#scheduleWeeklyBody button[aria-pressed="true"]')].length).toBe(3);
    // registered students have no course/unit/status/mix fields; the apply-from-today note is shown
    for (const node of ctx.d.querySelectorAll('[data-inquiry-only]')) expect(node.hidden).toBe(true);
    expect(ctx.d.getElementById('scheduleStudentNote').hidden).toBe(false);
    chip(ctx.d, I1).click();
    for (const node of ctx.d.querySelectorAll('[data-inquiry-only]')) expect(node.hidden).toBe(false);
    expect(ctx.d.getElementById('scheduleStudentNote').hidden).toBe(true);
  });

  it('rejects a malformed student schedule instead of showing partial data', () => {
    const bad = payload([{ id: S1, name: '재원생', grade: '중3', schedule: { ...schedule(), slots: [] } }]);
    expect(canonicalPlanner(bad)).toBeNull();
    expect(canonicalPlanner(payload([{ id: S1, name: 'a', schedule: null }, { id: S1, name: 'b', schedule: null }]))).toBeNull();
    expect(canonicalPlanner({ ...payload(), students: undefined })).not.toBeNull();
  });

  it('changes an existing student schedule through the individual schedule RPC and proves it from the reloaded planner', async () => {
    const after = payload([{ id: S1, name: '재원생', grade: '중3', schedule: schedule(2, [[2, '16:00'], [3, '17:00'], [5, '20:00']]) }]);
    const ctx = setup([{ data: payload() }, (fn) => (fn === 'admin_save_individual_recurring_schedule'
      ? { data: { result: 'saved', schedule: schedule(2, [[2, '16:00'], [3, '17:00'], [5, '20:00']]) } } : { data: after })]);
    await ctx.controller.refresh();
    chip(ctx.d, `student:${S1}`).click();
    cellButton(ctx.d, 1, '15:00').click(); // release Monday
    cellButton(ctx.d, 2, '16:00').click(); // pick Tuesday
    submit(ctx.d);
    await flush();
    const save = ctx.calls.find(([fn]) => fn === 'admin_save_individual_recurring_schedule');
    expect(save).toBeTruthy();
    expect(save[1]).toMatchObject({ p_student_id: S1, p_expected_revision: 1, p_mode: 'basic', p_effective_to: null });
    expect(save[1].p_effective_from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(save[1].p_slots).toEqual([{ weekday: 2, start_time: '16:00' }, { weekday: 3, start_time: '17:00' }, { weekday: 5, start_time: '20:00' }]);
    expect(ctx.calls.some(([fn]) => fn === 'admin_save_schedule_assignment')).toBe(false);
    expect(ctx.d.getElementById('scheduleResult').textContent).toContain('저장했습니다');
  });

  it('first-time schedule for a student without one starts at revision 0, and an unproven save is never shown as saved', async () => {
    const ctx = setup([{ data: payload() }, (fn) => (fn === 'admin_save_individual_recurring_schedule'
      ? { data: { result: 'saved', schedule: schedule(1) } } : { data: payload() })]);
    await ctx.controller.refresh();
    chip(ctx.d, `student:${S2}`).click();
    for (const [w, t] of [[1, '16:00'], [2, '16:00'], [3, '16:00']]) cellButton(ctx.d, w, t).click();
    submit(ctx.d);
    await flush();
    const save = ctx.calls.find(([fn]) => fn === 'admin_save_individual_recurring_schedule');
    expect(save[1].p_expected_revision).toBe(0);
    // the reloaded planner still shows no schedule: not proven
    expect(ctx.d.getElementById('scheduleResult').textContent).toContain('저장 결과 확인 필요');
  });
});

let db;
afterEach(async () => { if (db) await db.close(); db = null; });
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];

describe('admin_schedule_planner with registered students (database)', () => {
  it('returns active students with their schedule, accepts consult_scheduled inquiries and excludes inactive students', async () => {
    db = await createOpsDb(OPS_MIGRATIONS, { supabaseDefaultPrivileges: true });
    await asActor(db);
    const active = (await one(`select public.admin_create_student('가재원','중2','','active',false,'','',null,'') id`)).id;
    const quiet = (await one(`select public.admin_create_student('나휴원','중2','','active',false,'','',null,'') id`)).id;
    await db.query(`select public.admin_save_individual_recurring_schedule($1,$2,0,'basic','2099-01-01',null,$3::jsonb)`,
      [uuid(1), active, JSON.stringify([{ weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' }])]);
    await db.query(`update public.students set status='paused' where id=$1`, [quiet]);
    const inquiryId = (await one(`select public.admin_create_admission_inquiry($1,'상담생','중2','보호자','01011110000','') id`, [uuid(2)])).id;
    const revision = (await one(`select revision from public.admission_inquiries where id=$1`, [inquiryId])).revision;
    await db.query(`select public.admin_transition_admission($1,$2,'consult_scheduled','2026-12-10T07:00:00Z',null)`, [inquiryId, revision]);

    const planner = (await one(`select public.admin_schedule_planner() v`)).v;
    expect(planner.students.map((s) => s.name)).toEqual(['가재원']);
    expect(planner.students[0].schedule.slots).toHaveLength(3);
    expect(planner.inquiries.map((i) => i.id)).toEqual([inquiryId]);
    expect(canonicalPlanner(planner)).not.toBeNull();

    // a consultation that is scheduled/just held can be assigned time
    const saved = (await one(`select public.admin_save_schedule_assignment($1,$2,0,'중2 수학','함수','basic','consulting',true,$3::jsonb) v`,
      [uuid(3), inquiryId, JSON.stringify([{ weekday: 2, start_time: '15:00' }, { weekday: 4, start_time: '15:00' }, { weekday: 5, start_time: '15:00' }])])).v;
    expect(saved.result).toBe('saved');
  });
});
