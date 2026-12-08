import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindConsultationScheduleAdmin } from '../src/portal/consultation-schedule-admin.js';
import { activateAdminView } from '../src/portal/admin-shell.js';
import { occupancyGrid } from './helpers/schedule-occupancy-grid.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const start = html.indexOf('<section id=consultationScheduleSection');
const sectionHtml = html.slice(start, html.indexOf('<!-- /consultationScheduleSection -->', start));
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

// Planner identities are UUID database columns: deterministic canonical UUID fixtures.
const I1 = '10000000-0000-4000-8000-000000000001';
const I2 = '10000000-0000-4000-8000-000000000002';
const I9 = '10000000-0000-4000-8000-000000000009';
const A1 = '20000000-0000-4000-8000-000000000001';
const A2 = '20000000-0000-4000-8000-000000000002';
const A7 = '20000000-0000-4000-8000-000000000007';
const A9 = '20000000-0000-4000-8000-000000000009';
const B1 = '30000000-0000-4000-8000-000000000001';

const savedA = (slots = [['1', '15:00', '17:00'], ['3', '17:00', '19:00'], ['5', '20:00', '22:00']], revision = 1) => ({
  id: A1, inquiry_id: I1, course_title: '중2 수학', unit_title: '함수', mode: 'basic', status: 'consulting', mix_reviewed: true, revision,
  slots: slots.map(([weekday, s, e]) => ({ weekday: Number(weekday), start_time: s, end_time: e })),
});
const payload = ({ nameA = '가학생', assignments = [savedA()] } = {}) => ({
  capacity: 6,
  inquiries: [{ id: I1, student_name: nameA, grade: '중2', state: 'consulted' }, { id: I2, student_name: '나학생', grade: '고1', state: 'decision_pending' }],
  assignments,
  occupancy: occupancyGrid([
    [1, '15:00', 2, 1, [{ label: '중2 · 공통수학 · 함수', count: 3 }]],
    [1, '16:00', 4, 1, [{ label: '중2 · 공통수학 · 함수', count: 5 }]],
  ]),
});
// A well-formed admin_save_schedule_assignment success envelope for the given assignment.
const saved = (assignment = savedA(undefined, 2)) => ({ data: { result: 'saved', assignment, occupancy: occupancyGrid() } });

// Server double for admin_save_schedule_assignment / admin_schedule_planner, mirroring the migration:
// the stored row is the submitted payload at revision expected + 1 with derived end times; the save
// envelope echoes p_slots as submitted (no end_time).
const endTime = (mode, weekday, start) => {
  const [h, m] = start.split(':').map(Number);
  const end = h * 60 + m + (mode === 'intensive' && weekday === 6 ? 180 : 120);
  return `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
};
const committed = (args, overrides = {}) => ({
  id: args.p_inquiry_id === I1 ? A1 : B1, inquiry_id: args.p_inquiry_id,
  course_title: args.p_course_title.trim(), unit_title: args.p_unit_title.trim(), mode: args.p_mode, status: args.p_status,
  mix_reviewed: args.p_mix_reviewed, revision: args.p_expected_revision + 1,
  slots: args.p_slots.map(({ weekday, start_time: s }) => ({ weekday, start_time: s, end_time: endTime(args.p_mode, weekday, s) })),
  ...overrides,
});
const savedFor = (args, overrides = {}) => ({
  data: { result: 'saved', assignment: { ...committed(args), slots: args.p_slots, ...overrides }, occupancy: occupancyGrid() },
});
// Response functions: echo this save call, or list the latest save as committed in the planner.
const echoSaved = (overrides) => (fn, args) => savedFor(args, overrides);
const plannerAfterSave = (overrides, base = payload()) => (fn, args, calls) => {
  const [, last] = calls.filter(([name]) => name === 'admin_save_schedule_assignment').at(-1);
  const others = base.assignments.filter((row) => row.inquiry_id !== last.p_inquiry_id);
  return { data: { ...base, assignments: [...others, committed(last, overrides)] } };
};

function setup(responses = [{ data: payload() }], options = {}) {
  const dom = new JSDOM(`<main>${sectionHtml}</main>`);
  const d = dom.window.document;
  const calls = [];
  const client = { rpc: vi.fn(async (fn, args) => {
    calls.push([fn, args]);
    const next = responses.length > 1 ? responses.shift() : responses[0];
    return typeof next === 'function' ? next(fn, args, calls) : next;
  }) };
  let n = 0;
  const controller = bindConsultationScheduleAdmin(d, { client, isCurrent: options.isCurrent, newRequestId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` });
  return { dom, d, calls, controller };
}

const chip = (d, id) => d.querySelector(`#scheduleStudentChips [data-inquiry-id="${id}"]`);
const cell = (d, weekday, time) => d.querySelector(`#scheduleWeeklyBody td[data-weekday="${weekday}"][data-time="${time}"]`);
const startButton = (d, weekday, time) => cell(d, weekday, time)?.querySelector('button');
const pressed = (d) => [...d.querySelectorAll('#scheduleWeeklyBody button[aria-pressed="true"]')]
  .map((b) => `${b.closest('td').dataset.weekday}@${b.closest('td').dataset.time}`).sort();
const summary = (d) => [...d.querySelectorAll('#scheduleSelectedSummary li')].map((li) => li.textContent);
const saves = (calls) => calls.filter(([fn]) => fn === 'admin_save_schedule_assignment');
const submit = (d) => d.getElementById('scheduleAssignmentForm').dispatchEvent(new d.defaultView.Event('submit', { bubbles: true, cancelable: true }));
const pickMode = (d, mode) => {
  const radio = d.querySelector(`input[name=scheduleMode][value=${mode}]`);
  radio.checked = true;
  radio.dispatchEvent(new d.defaultView.Event('change', { bubbles: true }));
};
const dragEvent = (d, type, data) => {
  const event = new d.defaultView.Event(type, { bubbles: true, cancelable: true });
  const store = data;
  event.dataTransfer = { setData(_t, v) { store.value = v; }, getData() { return store.value || ''; }, effectAllowed: '', dropEffect: '' };
  return event;
};
const fillConfirm = (d) => {
  d.getElementById('scheduleCourse').value = '중2 수학';
  d.getElementById('scheduleUnit').value = '함수';
  d.getElementById('scheduleMixReviewed').checked = true;
};

describe('학습시간 배정 — 학생 이름 + 시작시간 UI', () => {
  it('is a dedicated view: student chips, then the start-time grid, then the pre-save confirmation', () => {
    expect(html).toContain('data-admin-view=consultation-schedule');
    expect(start).toBeGreaterThan(0);
    const chips = sectionHtml.indexOf('id=scheduleStudentChips');
    expect(chips).toBeGreaterThan(0);
    expect(chips).toBeLessThan(sectionHtml.indexOf('id=scheduleWeeklyTable'));
    expect(sectionHtml.indexOf('id=scheduleWeeklyTable')).toBeLessThan(sectionHtml.indexOf('id=scheduleConfirm'));
    expect(sectionHtml.indexOf('id=scheduleConfirm')).toBeLessThan(sectionHtml.indexOf('id=scheduleAssignmentForm'));
    // No direct weekday/time/duration input in the default flow.
    expect(sectionHtml).not.toContain('data-slot-weekday');
    expect(sectionHtml).not.toContain('data-slot-time');
    expect(sectionHtml).not.toMatch(/type=(?:time|number)/);
    expect(sectionHtml).not.toContain('id=scheduleInquiry');
    expect(sectionHtml).toContain('저장 전 확인');
    const d = new JSDOM('<button data-admin-view=consultation-schedule></button><section id=consultationScheduleSection hidden></section><section id=adminDashboard></section><h1 id=adminViewTitle></h1>').window.document;
    expect(activateAdminView(d, 'consultation-schedule')).toBe('consultation-schedule');
    expect(d.getElementById('consultationScheduleSection').hidden).toBe(false);
    expect(d.getElementById('adminViewTitle').textContent).toBe('학습시간 배정');
  });

  it('renders student name chips as draggable toggle buttons with remote text kept inert', async () => {
    const ctx = setup([{ data: payload({ nameA: '<img src=x onerror=alert(1)>' }) }]);
    await ctx.controller.refresh();
    const a = chip(ctx.d, I1);
    expect(a.tagName).toBe('BUTTON');
    expect(a.type).toBe('button');
    expect(a.getAttribute('draggable')).toBe('true');
    expect(a.getAttribute('aria-pressed')).toBe('false');
    expect(a.textContent).toContain('<img');
    expect(ctx.d.querySelector('#consultationScheduleSection img')).toBeNull();
    expect(ctx.d.getElementById('scheduleConfirm').hidden).toBe(true);
    a.click();
    expect(a.getAttribute('aria-pressed')).toBe('true');
    expect(chip(ctx.d, I2).getAttribute('aria-pressed')).toBe('false');
    expect(ctx.d.getElementById('scheduleConfirm').hidden).toBe(false);
  });

  it('shows only actionable 30-minute starts with interval capacity and an accessible name', async () => {
    const ctx = setup();
    await ctx.controller.refresh();
    chip(ctx.d, I2).click();
    expect(cell(ctx.d, 1, '11:00').querySelector('button')).toBeNull();
    expect(startButton(ctx.d, 1, '20:00').disabled).toBe(false);
    expect(startButton(ctx.d, 1, '20:30').disabled).toBe(true);
    expect(startButton(ctx.d, 6, '17:00').disabled).toBe(false);
    expect(startButton(ctx.d, 6, '17:30').disabled).toBe(true);
    const mon = startButton(ctx.d, 1, '15:00');
    // Interval 15:00–17:00 covers the 16:00 cell with only 1 seat left.
    expect(mon.textContent).toContain('잔여 1');
    expect(mon.textContent).not.toContain('확정');
    const name = mon.getAttribute('aria-label');
    expect(name).toContain('월');
    expect(name).toContain('15:00');
    expect(name).toContain('17:00');
    expect(name).toContain('나학생');
    expect(name).toContain('잔여 1');
    expect(mon.title).toContain('확정 2');
    expect(mon.title).toContain('중2 · 공통수학 · 함수');
  });

  it('click path: student chip → start buttons, automatic end time, continuation cells and save gating', async () => {
    const ctx = setup();
    await ctx.controller.refresh();
    const d = ctx.d;
    startButton(d, 2, '15:00').click();
    expect(pressed(d)).toEqual([]);
    expect(d.getElementById('scheduleDraftStatus').textContent).toContain('학생');
    chip(d, I2).click();
    expect(pressed(d)).toEqual([]);
    expect(d.getElementById('scheduleSave').disabled).toBe(true);
    startButton(d, 2, '15:00').click();
    expect(pressed(d)).toEqual(['2@15:00']);
    expect(summary(d)).toEqual(['화 15:00 → 17:00']);
    for (const time of ['15:30', '16:00', '16:30']) {
      expect(cell(d, 2, time).classList.contains('schedule-continuation'), time).toBe(true);
      // Phase C: a legal start inside the selected interval stays actionable as a move target.
      expect(startButton(d, 2, time).disabled, time).toBe(false);
      expect(startButton(d, 2, time).getAttribute('aria-pressed'), time).toBe('false');
    }
    expect(cell(d, 2, '17:00').classList.contains('schedule-continuation')).toBe(false);
    expect(d.getElementById('scheduleDraftStatus').textContent).toBe('평일 2일 더 선택하세요.');
    startButton(d, 4, '17:00').click();
    startButton(d, 5, '19:30').click();
    expect(summary(d)).toEqual(['화 15:00 → 17:00', '목 17:00 → 19:00', '금 19:30 → 21:30']);
    expect(d.getElementById('scheduleSave').disabled).toBe(false);
    // A fourth weekday is refused with a visible reason, not silently added.
    startButton(d, 1, '18:00').click();
    expect(pressed(d)).toHaveLength(3);
    expect(d.getElementById('scheduleDraftStatus').textContent).toMatch(/평일 3일/);
  });

  it('drag and drop has parity with the click path and refuses non-start cells', async () => {
    const ctx = setup();
    await ctx.controller.refresh();
    const d = ctx.d;
    const store = {};
    chip(d, I2).dispatchEvent(dragEvent(d, 'dragstart', store));
    const blocked = dragEvent(d, 'dragover', store);
    startButton(d, 1, '20:30').dispatchEvent(blocked);
    expect(blocked.defaultPrevented).toBe(false);
    startButton(d, 1, '20:30').dispatchEvent(dragEvent(d, 'drop', store));
    expect(pressed(d)).toEqual([]);
    const allowed = dragEvent(d, 'dragover', store);
    startButton(d, 3, '17:00').dispatchEvent(allowed);
    expect(allowed.defaultPrevented).toBe(true);
    startButton(d, 3, '17:00').dispatchEvent(dragEvent(d, 'drop', store));
    expect(chip(d, I2).getAttribute('aria-pressed')).toBe('true');
    expect(pressed(d)).toEqual(['3@17:00']);
    expect(summary(d)).toEqual(['수 17:00 → 19:00']);
  });

  it('opens an existing assignment selected, moves one start, and saves only that change with CAS and request id', async () => {
    const ctx = setup([{ data: payload() }, echoSaved(), plannerAfterSave()]);
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    expect(d.querySelector('input[name=scheduleMode][value=basic]').checked).toBe(true);
    expect(pressed(d)).toEqual(['1@15:00', '3@17:00', '5@20:00']);
    expect(summary(d)).toEqual(['월 15:00 → 17:00', '수 17:00 → 19:00', '금 20:00 → 22:00']);
    expect(d.getElementById('scheduleCourse').value).toBe('중2 수학');
    startButton(d, 1, '18:00').click();
    expect(pressed(d)).toEqual(['1@18:00', '3@17:00', '5@20:00']);
    expect(d.getElementById('scheduleConfirmSlots').textContent).toContain('월 18:00 → 20:00');
    d.getElementById('scheduleMixReviewed').checked = true;
    submit(d); await flush();
    const [, args] = saves(ctx.calls)[0];
    expect(args).toMatchObject({ p_inquiry_id: I1, p_expected_revision: 1, p_mode: 'basic', p_status: 'consulting', p_mix_reviewed: true, p_course_title: '중2 수학', p_unit_title: '함수' });
    expect(args.p_slots).toEqual([{ weekday: 1, start_time: '18:00' }, { weekday: 3, start_time: '17:00' }, { weekday: 5, start_time: '20:00' }]);
    expect(args.p_request_id).toMatch(/^00000000-/);
    expect(d.getElementById('scheduleResult').textContent).toContain('저장했습니다');
    expect(pressed(d)).toEqual(['1@18:00', '3@17:00', '5@20:00']);
    expect(d.getElementById('scheduleMixReviewed').checked).toBe(false);
  });

  it('keeps only the valid subset on mode change and blocks save until the exact pattern is chosen', async () => {
    const ctx = setup();
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    expect(d.getElementById('scheduleSave').disabled).toBe(false);
    pickMode(d, 'intensive');
    expect(pressed(d)).toEqual(['1@15:00', '3@17:00']);
    expect(d.getElementById('scheduleDraftStatus').textContent).toContain('금 20:00');
    expect(d.getElementById('scheduleSave').disabled).toBe(true);
    startButton(d, 6, '11:00').click();
    expect(summary(d)).toContain('토 11:00 → 14:00');
    expect(d.getElementById('scheduleSave').disabled).toBe(false);
    expect(d.getElementById('scheduleConfirmMode').textContent).toContain('집중');
  });

  it('owns the draft by student: switching discards unsaved changes instead of carrying them over', async () => {
    const ctx = setup();
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    startButton(d, 1, '18:00').click();
    d.getElementById('scheduleCourse').value = 'A 임시 과정';
    chip(d, I2).click();
    expect(pressed(d)).toEqual([]);
    expect(d.getElementById('scheduleCourse').value).toBe('');
    expect(d.getElementById('scheduleConfirmStudent').textContent).toContain('나학생');
    chip(d, I1).click();
    expect(pressed(d)).toEqual(['1@15:00', '3@17:00', '5@20:00']);
    expect(d.getElementById('scheduleCourse').value).toBe('중2 수학');
    expect(saves(ctx.calls)).toHaveLength(0);
  });

  it('never lets a late save for student A write status or reset the draft of student B', async () => {
    const pending = deferred();
    const ctx = setup([{ data: payload() }, () => pending.promise, { data: payload() }]);
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    startButton(d, 1, '18:00').click();
    d.getElementById('scheduleMixReviewed').checked = true;
    submit(d); await flush();
    expect(saves(ctx.calls)).toHaveLength(1);
    chip(d, I2).click();
    startButton(d, 2, '15:00').click();
    pending.resolve(savedFor(saves(ctx.calls)[0][1]));
    await flush();
    expect(d.getElementById('scheduleResult').textContent).toBe('');
    expect(pressed(d)).toEqual(['2@15:00']);
    expect(d.getElementById('scheduleConfirmStudent').textContent).toContain('나학생');
    expect(ctx.calls.filter(([fn]) => fn === 'admin_schedule_planner')).toHaveLength(2);
  });

  it('saves with the revision the draft was built from, so a newer server change is CAS-rejected, not overwritten', async () => {
    const pending = deferred();
    const bSavedElsewhere = { ...savedA([['2', '15:00', '17:00'], ['4', '15:00', '17:00'], ['5', '15:00', '17:00']], 1), id: B1, inquiry_id: I2 };
    const ctx = setup([{ data: payload() }, () => pending.promise, { data: payload({ assignments: [savedA(), bSavedElsewhere] }) }, saved({ ...bSavedElsewhere, revision: 1 }), { data: payload() }]);
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    d.getElementById('scheduleMixReviewed').checked = true;
    submit(d); await flush();
    chip(d, I2).click();
    for (const [weekday, time] of [[1, '15:00'], [3, '17:00'], [5, '19:00']]) startButton(d, weekday, time).click();
    pending.resolve(saved());
    await flush();
    // B's in-progress draft survives A's post-save reload, which also carried B's newer server revision.
    expect(pressed(d)).toEqual(['1@15:00', '3@17:00', '5@19:00']);
    fillConfirm(d);
    submit(d); await flush();
    const [, args] = saves(ctx.calls).at(-1);
    expect(args.p_inquiry_id).toBe(I2);
    expect(args.p_expected_revision).toBe(0);
  });

  it('reloads server truth after capacity or CAS rejection and never shows the optimistic draft as saved', async () => {
    for (const message of ['schedule capacity exceeded', 'schedule assignment changed']) {
      const ctx = setup([{ data: payload() }, { error: { message } }, { data: payload() }]);
      await ctx.controller.refresh();
      const d = ctx.d;
      chip(d, I1).click();
      startButton(d, 1, '18:00').click();
      d.getElementById('scheduleMixReviewed').checked = true;
      submit(d); await flush();
      expect(ctx.calls.filter(([fn]) => fn === 'admin_schedule_planner'), message).toHaveLength(2);
      expect(d.getElementById('scheduleResult').textContent, message).not.toContain('저장했습니다');
      expect(d.getElementById('scheduleResult').textContent, message).toMatch(/정원 6명|다른 관리자/);
      expect(d.getElementById('scheduleResult').textContent, message).toContain('저장된 일정');
      expect(pressed(d), message).toEqual(['1@15:00', '3@17:00', '5@20:00']);
    }
  });

  it('retries an uncertain save with the same request id but mints a new id for a changed payload', async () => {
    const ctx = setup([{ data: payload() }, { error: { message: 'Failed to fetch' } }, { error: { message: 'Failed to fetch' } }, { error: { message: 'Failed to fetch' } }]);
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I2).click();
    for (const [weekday, time] of [[1, '15:00'], [3, '17:00'], [5, '19:00']]) startButton(d, weekday, time).click();
    fillConfirm(d);
    submit(d); await flush();
    submit(d); await flush();
    startButton(d, 5, '18:00').click();
    submit(d); await flush();
    const ids = saves(ctx.calls).map(([, args]) => args.p_request_id);
    expect(ids).toHaveLength(3);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(d.getElementById('scheduleResult').textContent).toContain('Failed to fetch');
  });

  it('still requires the mix review acknowledgement before any save call', async () => {
    const ctx = setup();
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    submit(d); await flush();
    expect(saves(ctx.calls)).toHaveLength(0);
    expect(d.getElementById('scheduleResult').textContent).toContain('과정 구성');
  });

  it('publishes only the newest refresh and suppresses stale errors', async () => {
    const slow = deferred();
    const ctx = setup([() => slow.promise, { data: payload({ nameA: '최신' }) }]);
    const first = ctx.controller.refresh();
    await ctx.controller.refresh();
    slow.resolve({ error: { message: '오래된 실패' } });
    await first;
    expect(ctx.d.getElementById('scheduleStudentChips').textContent).toContain('최신');
    expect(ctx.d.getElementById('scheduleError').textContent).toBe('');
  });

  it('re-enables save after an in-flight save settles while the operator is on another view', async () => {
    const pending = deferred(); let current = true;
    const ctx = setup([{ data: payload() }, () => pending.promise, { data: payload() }], { isCurrent: () => current });
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    d.getElementById('scheduleMixReviewed').checked = true;
    submit(d); await flush();
    expect(d.getElementById('scheduleSave').disabled).toBe(true);
    current = false; pending.resolve(savedFor(saves(ctx.calls)[0][1])); await flush();
    current = true; await ctx.controller.refresh();
    chip(d, I1).click();
    expect(d.getElementById('scheduleSave').disabled).toBe(false);
  });

  it('Phase D — a save started before leaving never regains authority after re-entering the same student', async () => {
    for (const [label, outcome] of [
      ['success', savedFor],
      ['definite rejection', { error: { message: 'schedule capacity exceeded' } }],
      ['uncertain failure', { error: { message: 'Failed to fetch' } }],
    ]) {
      const pending = deferred(); let current = true;
      const ctx = setup([{ data: payload() }, () => pending.promise, { data: payload() }], { isCurrent: () => current });
      await ctx.controller.refresh();
      const d = ctx.d;
      chip(d, I1).click();
      startButton(d, 1, '18:00').click();
      d.getElementById('scheduleMixReviewed').checked = true;
      submit(d); await flush();
      expect(saves(ctx.calls), label).toHaveLength(1);
      // Leave the screen, then come back to the same screen and the same student before A's save settles.
      current = false;
      ctx.controller.invalidate?.();
      current = true;
      await ctx.controller.refresh();
      chip(d, I1).click();
      startButton(d, 1, '19:00').click();
      expect(pressed(d), label).toEqual(['1@19:00', '3@17:00', '5@20:00']);
      const focused = startButton(d, 1, '19:00');
      focused.focus();
      pending.resolve(typeof outcome === 'function' ? outcome(saves(ctx.calls)[0][1]) : outcome);
      await flush();
      // The new draft stays exactly intact: no canonical reload, no old result/error, no focus move.
      expect(pressed(d), label).toEqual(['1@19:00', '3@17:00', '5@20:00']);
      expect(summary(d)[0], label).toBe('월 19:00 → 21:00');
      expect(ctx.calls.filter(([fn]) => fn === 'admin_schedule_planner'), label).toHaveLength(2);
      expect(d.getElementById('scheduleResult').textContent, label).toBe('');
      expect(d.getElementById('scheduleError').textContent, label).toBe('');
      expect(d.activeElement === focused, label).toBe(true);
      expect(d.getElementById('scheduleAssignmentForm').getAttribute('aria-busy'), label).toBe('false');
    }
  });

  it('Phase D — keeps the uncertain request id of a save that settled after exit for the same payload', async () => {
    const pending = deferred(); let current = true;
    const fail = { error: { message: 'Failed to fetch' } };
    const ctx = setup([{ data: payload() }, () => pending.promise, { data: payload() }, fail], { isCurrent: () => current });
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    d.getElementById('scheduleMixReviewed').checked = true;
    submit(d); await flush();
    current = false; ctx.controller.invalidate?.(); current = true;
    await ctx.controller.refresh();
    pending.resolve(fail); await flush();
    chip(d, I1).click();
    d.getElementById('scheduleMixReviewed').checked = true;
    submit(d); await flush();
    const ids = saves(ctx.calls).map(([, args]) => args.p_request_id);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  it('Phase D — rejects an incomplete or malformed occupancy grid and never shows assumed seats', async () => {
    const full = occupancyGrid();
    const variants = {
      'missing cell': full.filter((row) => !(row.weekday === 2 && row.start_time === '16:00')),
      duplicate: [...full.slice(0, -1), full[3]],
      'out-of-grid': [...full.slice(0, -1), { ...full[0], start_time: '14:30' }],
      'malformed count': full.map((row, index) => (index === 5 ? { ...row, confirmed: '1' } : row)),
      'malformed remaining': full.map((row, index) => (index === 5 ? { ...row, remaining: 9 } : row)),
      'malformed row': full.map((row, index) => (index === 5 ? null : row)),
    };
    for (const [label, occupancy] of Object.entries(variants)) {
      const ctx = setup([{ data: { ...payload(), occupancy } }]);
      expect(await ctx.controller.refresh(), label).toBe(false);
      const d = ctx.d;
      expect(d.getElementById('scheduleError').textContent, label).toContain('서버 응답 형식');
      const starts = [...d.querySelectorAll('#scheduleWeeklyBody td > button')];
      expect(starts.length, label).toBeGreaterThan(0);
      expect(starts.some((button) => /잔여/.test(button.textContent)), label).toBe(false);
      const open = startButton(d, 2, '15:00');
      expect(open.textContent, label).toBe('확인 불가');
      expect(open.disabled, label).toBe(true);
      expect(open.getAttribute('aria-label'), label).toContain('확인 불가');
    }
  });

  it('Phase D — treats a null or malformed save envelope as unconfirmed and retries with the same request id', async () => {
    for (const [label, envelope] of [
      ['null', { data: null }],
      ['bare result', { data: { result: 'saved' } }],
      ['other inquiry', saved({ ...savedA(), inquiry_id: I2 })],
      ['partial occupancy', { data: { ...saved().data, occupancy: occupancyGrid().slice(2) } }],
    ]) {
      const ctx = setup([{ data: payload() }, envelope, { data: payload() }, echoSaved(), plannerAfterSave(), echoSaved()]);
      await ctx.controller.refresh();
      const d = ctx.d;
      chip(d, I1).click();
      startButton(d, 1, '18:00').click();
      d.getElementById('scheduleMixReviewed').checked = true;
      submit(d); await flush();
      const result = d.getElementById('scheduleResult').textContent;
      expect(result, label).not.toContain('저장했습니다');
      expect(result, label).toContain('저장 결과 확인 필요');
      // Canonical planner state was reconciled, but the operator's draft is left exactly as submitted.
      expect(ctx.calls.filter(([fn]) => fn === 'admin_schedule_planner'), label).toHaveLength(2);
      expect(pressed(d), label).toEqual(['1@18:00', '3@17:00', '5@20:00']);
      expect(d.getElementById('scheduleMixReviewed').checked, label).toBe(true);
      // Same payload → same request id; a confirmed success then retires it.
      submit(d); await flush();
      expect(d.getElementById('scheduleResult').textContent, label).toContain('저장했습니다');
      d.getElementById('scheduleMixReviewed').checked = true;
      submit(d); await flush();
      const ids = saves(ctx.calls).map(([, args]) => args.p_request_id);
      expect(ids, label).toHaveLength(3);
      expect(ids[1], label).toBe(ids[0]);
      expect(ids[2], label).not.toBe(ids[0]);
    }
  });

  // Phase E flips the Phase D expectation: a planner row that proves exactly the submitted intent at
  // the expected next revision is a reconciled success, not an unconfirmed save.
  it('Phase E — reconciles an unconfirmed save as saved when the planner proves the submitted intent', async () => {
    const bCommitted = { ...savedA([['1', '15:00', '17:00'], ['3', '17:00', '19:00'], ['5', '19:00', '21:00']], 1), id: B1, inquiry_id: I2 };
    const ctx = setup([{ data: payload() }, { data: null }, { data: payload({ assignments: [savedA(), bCommitted] }) }]);
    await ctx.controller.refresh();
    const d = ctx.d;
    expect(chip(d, I2).textContent).not.toContain('배정됨');
    chip(d, I2).click();
    for (const [weekday, time] of [[1, '15:00'], [3, '17:00'], [5, '19:00']]) startButton(d, weekday, time).click();
    fillConfirm(d);
    submit(d); await flush();
    expect(chip(d, I2).textContent).toContain('배정됨');
    const result = d.getElementById('scheduleResult').textContent;
    expect(result).toContain('저장했습니다');
    expect(result).toContain('서버 시간표에서');
    expect(result).not.toContain('저장 결과 확인 필요');
    // The draft now carries the confirmed server truth (CAS base revision 1, explicit review cleared).
    expect(pressed(d)).toEqual(['1@15:00', '3@17:00', '5@19:00']);
    expect(d.getElementById('scheduleMixReviewed').checked).toBe(false);
    d.getElementById('scheduleMixReviewed').checked = true;
    submit(d); await flush();
    const [first, second] = saves(ctx.calls).map(([, args]) => args);
    expect(second.p_expected_revision).toBe(1);
    expect(second.p_request_id).not.toBe(first.p_request_id);
  });

  // Student A: move Monday to 18:00 and save (expected revision 1 → 2).
  const editAndSave = async (ctx) => {
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    startButton(d, 1, '18:00').click();
    d.getElementById('scheduleMixReviewed').checked = true;
    submit(d); await flush();
    return d;
  };
  const expectUnconfirmedAndDraftKept = (d, label) => {
    const result = d.getElementById('scheduleResult').textContent;
    expect(result, label).toContain('저장 결과 확인 필요');
    expect(result, label).not.toContain('저장했습니다');
    // The operator's submitted draft is left exactly as it was, never replaced by another revision.
    expect(pressed(d), label).toEqual(['1@18:00', '3@17:00', '5@20:00']);
    expect(d.getElementById('scheduleCourse').value, label).toBe('중2 수학');
    expect(d.getElementById('scheduleMixReviewed').checked, label).toBe(true);
    expect(d.getElementById('scheduleAssignmentForm').getAttribute('aria-busy'), label).toBe('false');
  };
  const expectSameIdRetry = async (ctx, d, label) => {
    submit(d); await flush();
    const ids = saves(ctx.calls).map(([, args]) => args.p_request_id);
    expect(ids, label).toHaveLength(2);
    expect(ids[1], label).toBe(ids[0]);
  };

  it('Phase E — never shows a contradictory success envelope as saved and retries with the same request id', async () => {
    for (const [label, overrides] of Object.entries({
      course: { course_title: '중3 수학' },
      unit: { unit_title: '방정식' },
      mode: { mode: 'intensive' },
      status: { status: 'trial' },
      mix_reviewed: { mix_reviewed: false },
      'moved slot': { slots: [{ weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:00' }, { weekday: 5, start_time: '20:00' }] },
      'missing slot': { slots: [{ weekday: 1, start_time: '18:00' }, { weekday: 3, start_time: '17:00' }] },
      'wrong end time': { slots: [{ weekday: 1, start_time: '18:00', end_time: '21:00' }, { weekday: 3, start_time: '17:00' }, { weekday: 5, start_time: '20:00' }] },
      'revision unchanged': { revision: 1 },
      'revision skipped': { revision: 3 },
    })) {
      // The planner still shows the old canonical row, so reconciliation cannot prove the save either.
      const ctx = setup([{ data: payload() }, echoSaved(overrides), { data: payload() }, { error: { message: 'Failed to fetch' } }]);
      const d = await editAndSave(ctx);
      expect(ctx.calls.filter(([fn]) => fn === 'admin_schedule_planner'), label).toHaveLength(2);
      expectUnconfirmedAndDraftKept(d, label);
      await expectSameIdRetry(ctx, d, label);
    }
  });

  it('Phase E — keeps the request id and the draft when the planner proves a different canonical assignment', async () => {
    for (const [label, envelope, planner] of [
      ['null envelope, newer revision', { data: null }, plannerAfterSave({ revision: 3 })],
      ['null envelope, other content', { data: null }, plannerAfterSave({ unit_title: '방정식' })],
      ['null envelope, unchanged row', { data: null }, { data: payload() }],
      ['contradictory envelope, other slots', echoSaved({ mode: 'intensive' }), plannerAfterSave({ slots: savedA().slots, revision: 2 })],
    ]) {
      const ctx = setup([{ data: payload() }, envelope, planner, { error: { message: 'Failed to fetch' } }]);
      const d = await editAndSave(ctx);
      expectUnconfirmedAndDraftKept(d, label);
      await expectSameIdRetry(ctx, d, label);
    }
  });

  it('Phase E — keeps the request id and fails closed when the reconciling planner is null or malformed', async () => {
    for (const [label, planner] of [
      ['null planner', { data: null }],
      ['planner error', { error: { message: 'Failed to fetch' } }],
      ['partial grid', { data: { ...payload(), occupancy: occupancyGrid().slice(1) } }],
    ]) {
      const ctx = setup([{ data: payload() }, { data: { result: 'saved' } }, planner, { error: { message: 'Failed to fetch' } }]);
      const d = await editAndSave(ctx);
      expectUnconfirmedAndDraftKept(d, label);
      expect(d.getElementById('scheduleResult').textContent, label).toContain('다시 불러오지 못했습니다');
      await expectSameIdRetry(ctx, d, label);
    }
  });

  it('Phase E — a valid envelope is shown as saved only when the reloaded planner still proves the intent', async () => {
    for (const [label, planner] of [
      ['planner shows a newer revision', plannerAfterSave({ revision: 3 })],
      ['planner shows other content', plannerAfterSave({ status: 'trial' })],
      ['planner shows the old row', { data: payload() }],
      ['planner unavailable', { data: null }],
    ]) {
      const ctx = setup([{ data: payload() }, echoSaved(), planner, { error: { message: 'Failed to fetch' } }]);
      const d = await editAndSave(ctx);
      expectUnconfirmedAndDraftKept(d, label);
      await expectSameIdRetry(ctx, d, label);
    }
  });

  // ── Phase F: planner identity completeness ─────────────────────────────────────
  const inquiryRow = (overrides = {}) => ({ id: I1, student_name: '가학생', grade: '중2', state: 'consulted', ...overrides });
  const malformedPlanners = (base = payload()) => ({
    'duplicate inquiry (normal first, contradictory second)': { ...base, inquiries: [...base.inquiries, inquiryRow({ student_name: '위조학생', converted_student_id: 's9' })] },
    'duplicate assignment id': { ...base, assignments: [...base.assignments, { ...base.assignments[0], inquiry_id: I2 }] },
    'null inquiry row': { ...base, inquiries: [...base.inquiries, null] },
    'null assignment row': { ...base, assignments: [...base.assignments, null] },
    'inquiry id empty': { ...base, inquiries: [...base.inquiries, inquiryRow({ id: '' })] },
    'assignment inquiry missing': { ...base, assignments: [...base.assignments, { ...savedA(), id: A7, inquiry_id: undefined }] },
    'assignment slots malformed': { ...base, assignments: base.assignments.map((row) => ({ ...row, slots: 'mon' })) },
  });

  it('Phase F — ordinary load rejects every malformed planner with a load error, never invented data', async () => {
    const variants = {
      ...malformedPlanners(),
      'duplicate assignment inquiry (normal first, contradictory second)': {
        ...payload(), assignments: [savedA(), { ...savedA([['2', '15:00', '17:00'], ['4', '15:00', '17:00'], ['5', '15:00', '17:00']], 9), id: A2 }],
      },
    };
    for (const [label, data] of Object.entries(variants)) {
      const ctx = setup([{ data }]);
      expect(await ctx.controller.refresh(), label).toBe(false);
      const d = ctx.d;
      expect(d.getElementById('scheduleError').textContent, label).toContain('서버 응답 형식');
      // Nothing from the rejected response is shown, and it is not presented as "no students".
      expect(d.querySelectorAll('#scheduleStudentChips [data-inquiry-id]').length, label).toBe(0);
      expect(d.getElementById('scheduleStudentsEmpty').hidden, label).toBe(true);
      expect(d.getElementById('scheduleSave').disabled, label).toBe(true);
    }
  });

  it('Phase F — a malformed refresh never replaces the last validated planner', async () => {
    const ctx = setup([{ data: payload() }, { data: malformedPlanners()['duplicate inquiry (normal first, contradictory second)'] }]);
    expect(await ctx.controller.refresh()).toBe(true);
    const d = ctx.d;
    expect(await ctx.controller.refresh()).toBe(false);
    expect(d.getElementById('scheduleError').textContent).toContain('서버 응답 형식');
    expect([...d.querySelectorAll('#scheduleStudentChips [data-inquiry-id]')].map((node) => node.textContent))
      .toEqual(['가학생중2 · 배정됨', '나학생고1']);
  });

  it('Phase F — valid and empty planners still load normally', async () => {
    const empty = setup([{ data: { ...payload(), inquiries: [], assignments: [] } }]);
    expect(await empty.controller.refresh()).toBe(true);
    expect(empty.d.getElementById('scheduleError').textContent).toBe('');
    expect(empty.d.getElementById('scheduleStudentsEmpty').hidden).toBe(false);
    // An assignment of an inquiry the planner no longer lists (enrolled/closed) is not an error.
    const outOfScope = { ...savedA(), id: A9, inquiry_id: I9 };
    const ctx = setup([{ data: payload({ assignments: [savedA(), outOfScope] }) }]);
    expect(await ctx.controller.refresh()).toBe(true);
    expect(ctx.d.getElementById('scheduleError').textContent).toBe('');
    expect(chip(ctx.d, I1).textContent).toContain('배정됨');
    expect(chip(ctx.d, I2).textContent).not.toContain('배정됨');
    expect(ctx.d.querySelector(`[data-inquiry-id="${I9}"]`)).toBeNull();
  });

  it('Phase F — a reconciling planner with a matching row first and a contradictory duplicate second is unconfirmed', async () => {
    const duplicateAfterSave = (fn, args, calls) => {
      const { data } = plannerAfterSave()(fn, args, calls);
      const proving = data.assignments.find((row) => row.inquiry_id === I1);
      return { data: { ...data, assignments: [...data.assignments, { ...proving, id: A2, revision: 7, unit_title: '방정식' }] } };
    };
    for (const [label, envelope] of [['null envelope', { data: null }], ['valid envelope', echoSaved()]]) {
      const ctx = setup([{ data: payload() }, envelope, duplicateAfterSave, { error: { message: 'Failed to fetch' } }]);
      const d = await editAndSave(ctx);
      expectUnconfirmedAndDraftKept(d, label);
      await expectSameIdRetry(ctx, d, label);
    }
  });

  it('Phase F — every malformed reconciling planner keeps the request id, the draft and the selection', async () => {
    for (const label of Object.keys(malformedPlanners())) {
      // Without the malformed part, this planner would prove the save (the committed row is present).
      const planner = (fn, args, calls) => ({ data: malformedPlanners(plannerAfterSave()(fn, args, calls).data)[label] });
      const ctx = setup([{ data: payload() }, { data: null }, planner, { error: { message: 'Failed to fetch' } }]);
      const d = await editAndSave(ctx);
      expectUnconfirmedAndDraftKept(d, label);
      expect(chip(d, I1).getAttribute('aria-pressed'), label).toBe('true');
      await expectSameIdRetry(ctx, d, label);
    }
  });

  it('Phase F — a definite rejection followed by a malformed planner never claims the saved schedule was shown', async () => {
    const broken = malformedPlanners()['duplicate inquiry (normal first, contradictory second)'];
    const ctx = setup([{ data: payload() }, { error: { message: 'schedule assignment changed' } }, { data: broken }]);
    const d = await editAndSave(ctx);
    const result = d.getElementById('scheduleResult').textContent;
    expect(result).toContain('다른 관리자');
    expect(result).not.toContain('저장된 일정을 다시 표시했습니다');
    expect(result).toContain('최신 시간표를 다시 불러오지 못했습니다');
    expect(d.getElementById('scheduleError').textContent).toContain('서버 응답 형식');
  });

  // ── Phase H: structurally well-formed planners that are invalid in the schedule domain ──
  const rows = (list) => list.map(([weekday, s, e]) => ({ weekday, start_time: s, end_time: e }));
  // Each variant is well-formed (unique UUID identities, unique weekdays, end after start) but
  // impossible in the real schedule domain.
  const domainInvalidPlanners = (base = payload()) => ({
    'I2 weekday 30-minute duration': { ...base, assignments: [...base.assignments,
      { ...savedA(), id: B1, inquiry_id: I2, slots: rows([[1, '16:00', '16:30'], [3, '15:00', '17:00'], [5, '15:00', '17:00']]) }] },
    'I2 weekday 01:00–03:00': { ...base, assignments: [...base.assignments,
      { ...savedA(), id: B1, inquiry_id: I2, slots: rows([[1, '01:00', '03:00'], [3, '15:00', '17:00'], [5, '15:00', '17:00']]) }] },
    'omitted basic with Saturday': { ...base, assignments: [...base.assignments,
      { ...savedA(), id: A9, inquiry_id: I9, slots: rows([[1, '15:00', '17:00'], [3, '15:00', '17:00'], [6, '11:00', '14:00']]) }] },
    'omitted intensive Saturday 120 minutes': { ...base, assignments: [...base.assignments,
      { ...savedA(), id: A9, inquiry_id: I9, mode: 'intensive', slots: rows([[2, '15:00', '17:00'], [4, '15:00', '17:00'], [6, '11:00', '13:00']]) }] },
    'padded inquiry id': { ...base, inquiries: [...base.inquiries, inquiryRow({ id: ` ${I9}` })] },
  });

  it('Phase H — ordinary load rejects every domain-invalid planner without publishing any of it', async () => {
    for (const [label, data] of Object.entries(domainInvalidPlanners())) {
      const ctx = setup([{ data }]);
      expect(await ctx.controller.refresh(), label).toBe(false);
      const d = ctx.d;
      expect(d.getElementById('scheduleError').textContent, label).toContain('서버 응답 형식');
      expect(d.querySelectorAll('#scheduleStudentChips [data-inquiry-id]').length, label).toBe(0);
      expect(d.getElementById('scheduleStudentsEmpty').hidden, label).toBe(true);
      expect(d.getElementById('scheduleSave').disabled, label).toBe(true);
      // No seat number is derived from the rejected response.
      expect(d.querySelectorAll('#scheduleWeeklyBody button:not([disabled])').length, label).toBe(0);
    }
  });

  it('Phase H — a domain-invalid refresh keeps the student, the draft and the seat numbers untouched', async () => {
    // The student starts unassigned; a domain-invalid planner claims a 30-minute Mon 16:00 slot for them.
    const invalidOwn = { ...savedA(), slots: rows([[1, '16:00', '16:30'], [3, '15:00', '17:00'], [5, '15:00', '17:00']]) };
    const ctx = setup([{ data: payload({ assignments: [] }) }, { data: payload({ assignments: [invalidOwn] }) }]);
    expect(await ctx.controller.refresh()).toBe(true);
    const d = ctx.d;
    chip(d, I1).click();
    startButton(d, 2, '15:00').click();
    d.getElementById('scheduleCourse').value = '작성 중';
    // Mon 16:00–18:00 includes the 16:00 cell with 5 occupants: 1 seat left, nothing of the student's own.
    expect(startButton(d, 1, '16:00').textContent).toBe('잔여 1');
    expect(await ctx.controller.refresh()).toBe(false);
    expect(d.getElementById('scheduleError').textContent).toContain('서버 응답 형식');
    expect(chip(d, I1).getAttribute('aria-pressed')).toBe('true');
    expect(chip(d, I1).textContent).not.toContain('배정됨');
    expect(pressed(d)).toEqual(['2@15:00']);
    expect(d.getElementById('scheduleCourse').value).toBe('작성 중');
    // The rejected 30-minute slot is never subtracted as the student's own seat.
    expect(startButton(d, 1, '16:00').textContent).toBe('잔여 1');
  });

  it('Phase H — a domain-invalid reconciling planner is unconfirmed, keeps the draft and retries with the same id', async () => {
    for (const label of Object.keys(domainInvalidPlanners())) {
      for (const [envelopeLabel, envelope] of [['null envelope', { data: null }], ['valid envelope', echoSaved()]]) {
        // Without the domain-invalid part, this planner would prove the save (the committed row is present).
        const planner = (fn, args, calls) => ({ data: domainInvalidPlanners(plannerAfterSave()(fn, args, calls).data)[label] });
        const ctx = setup([{ data: payload() }, envelope, planner, { error: { message: 'Failed to fetch' } }]);
        const d = await editAndSave(ctx);
        const tag = `${label} / ${envelopeLabel}`;
        expectUnconfirmedAndDraftKept(d, tag);
        expect(chip(d, I1).getAttribute('aria-pressed'), tag).toBe('true');
        await expectSameIdRetry(ctx, d, tag);
      }
    }
  });

  it('Phase E — reconciliation never overwrites another student\'s newer local draft', async () => {
    const bServer = { ...savedA([['2', '15:00', '17:00'], ['4', '15:00', '17:00'], ['5', '15:00', '17:00']], 4), id: B1, inquiry_id: I2 };
    for (const [label, planner] of [
      ['reconciled success', plannerAfterSave(undefined, payload({ assignments: [savedA(), bServer] }))],
      ['canonical mismatch', { data: payload({ assignments: [savedA(), bServer] }) }],
    ]) {
      const pending = deferred();
      const ctx = setup([{ data: payload() }, () => pending.promise, planner]);
      await ctx.controller.refresh();
      const d = ctx.d;
      chip(d, I1).click();
      startButton(d, 1, '18:00').click();
      d.getElementById('scheduleMixReviewed').checked = true;
      submit(d); await flush();
      chip(d, I2).click();
      for (const [weekday, time] of [[1, '15:00'], [3, '17:00'], [5, '19:00']]) startButton(d, weekday, time).click();
      d.getElementById('scheduleCourse').value = 'B 작성 중';
      pending.resolve({ data: null });
      await flush();
      expect(pressed(d), label).toEqual(['1@15:00', '3@17:00', '5@19:00']);
      expect(d.getElementById('scheduleCourse').value, label).toBe('B 작성 중');
      expect(d.getElementById('scheduleResult').textContent, label).toBe('');
      // B's CAS base is still the revision its draft was built from, not the reloaded one.
      fillConfirm(d);
      submit(d); await flush();
      expect(saves(ctx.calls).at(-1)[1], label).toMatchObject({ p_inquiry_id: I2, p_expected_revision: 0 });
    }
  });

  it('shows remaining seats without counting the edited student against their own current slot', async () => {
    const ctx = setup();
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    // A's counted Mon 15:00–17:00 is part of the server occupancy: 16:00 has 5 occupants incl. A.
    expect(startButton(d, 1, '15:00').getAttribute('aria-label')).toContain('잔여 2');
    // Adjacent 17:00–19:00 does not overlap A's slot and the server reports no occupants there.
    expect(startButton(d, 1, '17:00').textContent).toBe('잔여 6');
    // Another student sees the server numbers unchanged.
    chip(d, I2).click();
    expect(startButton(d, 1, '15:00').textContent).toBe('잔여 1');
  });

  it('moves an existing start to a legal cell inside its own selected interval by click', async () => {
    for (const [target, end] of [['15:30', '17:30'], ['16:00', '18:00']]) {
      const ctx = setup();
      await ctx.controller.refresh();
      const d = ctx.d;
      chip(d, I1).click();
      const button = startButton(d, 1, target);
      expect(cell(d, 1, target).classList.contains('schedule-continuation'), target).toBe(true);
      expect(button.disabled, target).toBe(false);
      expect(button.textContent, target).toMatch(/^잔여 \d$/);
      expect(button.getAttribute('aria-label'), target).toContain('15:00 → 17:00');
      expect(button.getAttribute('aria-label'), target).toContain(`${target} 시작 → ${end} 종료`);
      button.click();
      expect(pressed(d), target).toEqual([`1@${target}`, '3@17:00', '5@20:00']);
      expect(summary(d)[0], target).toBe(`월 ${target} → ${end}`);
      expect(cell(d, 1, '15:00').classList.contains('schedule-continuation'), target).toBe(false);
    }
  });

  it('keeps keyboard focus on the moved start so keyboard and click behave the same', async () => {
    const ctx = setup();
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    const focusedCell = () => {
      const td = d.activeElement?.closest?.('td');
      return td ? `${td.dataset.weekday}@${td.dataset.time}` : String(d.activeElement?.tagName);
    };
    const button = startButton(d, 1, '16:00');
    button.focus();
    expect(focusedCell()).toBe('1@16:00');
    button.click();
    const moved = startButton(d, 1, '16:00');
    expect(focusedCell()).toBe('1@16:00');
    expect(d.activeElement === moved).toBe(true);
    expect(moved.getAttribute('aria-pressed')).toBe('true');
    expect(moved.textContent).toBe('16:00 → 18:00');
  });

  it('keeps invalid tail starts inside a selected interval disabled', async () => {
    const ctx = setup();
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    // Fri 20:00–22:00: 20:30, 21:00 and 21:30 would end after 22:00.
    for (const time of ['20:30', '21:00', '21:30']) {
      expect(cell(d, 5, time).classList.contains('schedule-continuation'), time).toBe(true);
      expect(startButton(d, 5, time).disabled, time).toBe(true);
    }
    startButton(d, 5, '21:00').click();
    expect(pressed(d)).toEqual(['1@15:00', '3@17:00', '5@20:00']);
  });

  const editorControls = (d) => [
    ...d.querySelectorAll('input[name=scheduleMode]'),
    d.getElementById('scheduleCourse'), d.getElementById('scheduleUnit'), d.getElementById('scheduleStatus'),
    d.getElementById('scheduleMixReviewed'),
  ];
  const enabledStarts = (d) => [...d.querySelectorAll('#scheduleWeeklyBody td > button')].filter((b) => !b.disabled).length;

  it('locks the whole editor of the student whose save is in flight, then shows the saved truth', async () => {
    const pending = deferred();
    const ctx = setup([{ data: payload() }, (fn, args) => pending.promise.then(() => savedFor(args)), plannerAfterSave()]);
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    startButton(d, 1, '18:00').click();
    d.getElementById('scheduleMixReviewed').checked = true;
    submit(d); await flush();
    expect(saves(ctx.calls)).toHaveLength(1);
    expect(d.getElementById('scheduleAssignmentForm').getAttribute('aria-busy')).toBe('true');
    expect(enabledStarts(d)).toBe(0);
    for (const control of editorControls(d)) expect(control.disabled, control.id || control.value).toBe(true);
    // Any attempt to edit while saving is ignored rather than silently lost later.
    startButton(d, 1, '15:00').click();
    pickMode(d, 'intensive');
    expect(pressed(d)).toEqual(['1@18:00', '3@17:00', '5@20:00']);
    expect(d.querySelector('input[name=scheduleMode][value=basic]').checked).toBe(true);
    pending.resolve();
    await flush();
    expect(d.getElementById('scheduleAssignmentForm').getAttribute('aria-busy')).toBe('false');
    expect(enabledStarts(d)).toBeGreaterThan(0);
    for (const control of editorControls(d)) expect(control.disabled, control.id || control.value).toBe(false);
    expect(pressed(d)).toEqual(['1@18:00', '3@17:00', '5@20:00']);
    expect(d.getElementById('scheduleResult').textContent).toContain('저장했습니다');
  });

  it('keeps another student editable during an in-flight save and re-locks on return', async () => {
    const pending = deferred();
    const ctx = setup([{ data: payload() }, () => pending.promise, { data: payload() }]);
    await ctx.controller.refresh();
    const d = ctx.d;
    chip(d, I1).click();
    d.getElementById('scheduleMixReviewed').checked = true;
    submit(d); await flush();
    chip(d, I2).click();
    expect(enabledStarts(d)).toBeGreaterThan(0);
    for (const control of editorControls(d)) expect(control.disabled).toBe(false);
    startButton(d, 2, '15:00').click();
    expect(pressed(d)).toEqual(['2@15:00']);
    chip(d, I1).click();
    expect(enabledStarts(d)).toBe(0);
    chip(d, I2).click();
    pending.resolve(saved());
    await flush();
    // A's completion never touches B's UI.
    expect(pressed(d)).toEqual([]);
    expect(enabledStarts(d)).toBeGreaterThan(0);
    expect(d.getElementById('scheduleAssignmentForm').getAttribute('aria-busy')).toBe('false');
    expect(d.getElementById('scheduleResult').textContent).toBe('');
  });

  it('keeps an uncertain request id per student and payload across student switches', async () => {
    const fail = { error: { message: 'Failed to fetch' } };
    const ctx = setup([{ data: payload() }, fail, fail, fail, fail]);
    await ctx.controller.refresh();
    const d = ctx.d;
    const pickB = () => { for (const [weekday, time] of [[1, '15:00'], [3, '17:00'], [5, '19:00']]) startButton(d, weekday, time).click(); };
    chip(d, I2).click();
    pickB(); fillConfirm(d);
    submit(d); await flush();
    // Another student's save in between gets its own id.
    chip(d, I1).click();
    d.getElementById('scheduleMixReviewed').checked = true;
    submit(d); await flush();
    chip(d, I2).click();
    pickB(); fillConfirm(d);
    submit(d); await flush();
    startButton(d, 5, '18:00').click();
    submit(d); await flush();
    const ids = saves(ctx.calls).map(([, args]) => [args.p_inquiry_id, args.p_request_id]);
    expect(ids).toHaveLength(4);
    expect(ids[1][1]).not.toBe(ids[0][1]);
    expect(ids[2]).toEqual(ids[0]);
    expect(ids[3][0]).toBe(I2);
    expect(ids[3][1]).not.toBe(ids[0][1]);
  });

  it('clears the matching pending id after success or a definitive rejection', async () => {
    for (const [label, outcome, followUps] of [
      ['success', echoSaved(), [plannerAfterSave()]],
      ['capacity', { error: { message: 'schedule capacity exceeded' } }, [{ data: payload() }]],
    ]) {
      const fail = { error: { message: 'Failed to fetch' } };
      const ctx = setup([{ data: payload() }, fail, outcome, ...followUps, fail]);
      await ctx.controller.refresh();
      const d = ctx.d;
      chip(d, I1).click();
      d.getElementById('scheduleMixReviewed').checked = true;
      submit(d); await flush();
      submit(d); await flush();
      d.getElementById('scheduleMixReviewed').checked = true;
      submit(d); await flush();
      const ids = saves(ctx.calls).map(([, args]) => args.p_request_id);
      expect(ids, label).toHaveLength(3);
      expect(ids[1], label).toBe(ids[0]);
      expect(ids[2], label).not.toBe(ids[0]);
    }
  });

  it('does not exclude a seat the server does not count (paused assignment)', async () => {
    const paused = { ...savedA(), status: 'paused' };
    const ctx = setup([{ data: payload({ assignments: [paused] }) }]);
    await ctx.controller.refresh();
    chip(ctx.d, I1).click();
    expect(startButton(ctx.d, 1, '15:00').getAttribute('aria-label')).toContain('잔여 1');
  });

  it('keeps 44px targets and an inner-only horizontal scroll for the grid', () => {
    const css = readFileSync(resolve(root, 'src/portal/portal.css'), 'utf8');
    expect(css).toMatch(/\.schedule-planner (?:button|input|select)[^{]*\{[^}]*min-height:44px/);
    expect(css).toMatch(/\.schedule-chip\{[^}]*min-height:44px/);
    expect(css).toMatch(/\.schedule-table-scroll\{[^}]*overflow:auto/);
    expect(css).toMatch(/\.schedule-continuation[^{]*\{[^}]*background/);
  });

  it('uses DOM text APIs and contains no unsafe innerHTML sink', () => {
    const source = readFileSync(resolve(root, 'src/portal/consultation-schedule-admin.js'), 'utf8');
    expect(source).not.toMatch(/\.innerHTML\s*=/);
    expect(source).toContain('textContent');
    expect(source).toContain("'admin_save_schedule_assignment'");
    expect(source).not.toMatch(/\.from\(/);
  });
});
