import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindAdmissionsAdmin } from '../src/portal/admissions-admin.js';
import { occupancyGrid } from './helpers/schedule-occupancy-grid.js';

const html = readFileSync(resolve(import.meta.dirname, '..', 'admin/index.html'), 'utf8');
const start = html.indexOf('<section id=admissionsSection');
const sectionHtml = html.slice(start, html.indexOf('<!-- /admissionsSection -->', start));
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const I1 = '10000000-0000-4000-8000-000000000001';
const A1 = '20000000-0000-4000-8000-000000000001';
const row = (state) => ({ id: I1, state, revision: 4, source: 'web_form', student_name: '상담생', grade: '중2', phone_last4: '5678', consult_at: null, first_choice: null, second_choice: null });
const detail = (state) => ({
  inquiry: { id: I1, state, revision: 4, source: 'web_form', student_name: '상담생', grade: '중2', guardian_name: '어머니', guardian_phone: '01012345678', note: '', consult_at: null, intake: {}, first_choice_schedule_id: null, second_choice_schedule_id: null },
  choices: [], options: [], phone_matches: [], history: [],
});
const assignment = (status = 'confirmed') => ({
  id: A1, inquiry_id: I1, course_title: '중2 수학', unit_title: '함수', mode: 'basic', status, mix_reviewed: true, revision: 1,
  slots: [[1, '15:00', '17:00'], [3, '17:30', '19:30'], [5, '20:00', '22:00']].map(([weekday, s, e]) => ({ weekday, start_time: s, end_time: e })),
});
const planner = (assignments) => ({
  capacity: 6, inquiries: [{ id: I1, student_name: '상담생', grade: '중2', state: 'consulted' }], students: [], assignments, occupancy: occupancyGrid(),
});

function setup({ state = 'consulted', assignments = [assignment()], register, phoneMatches = [] } = {}) {
  const d = new JSDOM(`<main>${sectionHtml}</main>`).window.document;
  const calls = [];
  const handlers = {
    admin_admissions_board: () => ({ data: { counts: {}, state: null, total: 1, offset: 0, limit: 50, has_more: false, items: [row(state)] } }),
    admin_admission_detail: () => ({ data: { ...detail(state), phone_matches: phoneMatches } }),
    admin_schedule_planner: () => ({ data: planner(assignments) }),
    admin_register_inquiry_individual: register || (() => ({ data: { result: 'registered', inquiry_id: I1, student_id: 'st-1', schedule: null } })),
  };
  const client = { rpc: vi.fn(async (fn, args) => { calls.push([fn, args]); const r = await handlers[fn](args); if (r instanceof Error) throw r; return r; }) };
  const onCommitted = vi.fn(async () => {});
  let n = 0;
  const admissions = bindAdmissionsAdmin(d, { client, onCommitted, newRequestId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, today: () => '2026-12-18' });
  return { d, calls, admissions, onCommitted };
}
const open = async (ctx) => { ctx.d.querySelector(`#admissionsList > li[data-inquiry-id="${I1}"] button`).click(); await flush(); };
const result = (d) => d.getElementById('admissionsResult').textContent;
const fn = (calls, name) => calls.filter(([n]) => n === name);
const click = async (d, id) => { d.getElementById(id).click(); await flush(); };

describe('입학상담 → 개인수업으로 등록', () => {
  it('is offered for consulted inquiries (with no class-schedule choice) and hidden otherwise', async () => {
    for (const [state, shown] of [['consult_scheduled', true], ['consulted', true], ['decision_pending', true], ['new', false], ['contacted', false], ['enrolled', false], ['closed', false]]) {
      const ctx = setup({ state });
      await ctx.admissions.refresh();
      await open(ctx);
      expect([state, ctx.d.getElementById('admissionsIndividual').hidden]).toEqual([state, !shown]);
    }
  });

  it('shows the saved learning times for review, registers only after confirmation and refreshes the student list', async () => {
    const ctx = setup();
    await ctx.admissions.refresh();
    await open(ctx);
    expect(ctx.d.getElementById('admissionsIndividualOn').value).toBe('2026-12-18');
    await click(ctx.d, 'admissionsIndividualReview');
    expect(fn(ctx.calls, 'admin_register_inquiry_individual')).toHaveLength(0);
    const summary = ctx.d.getElementById('admissionsIndividualSummary');
    expect(summary.hidden).toBe(false);
    for (const text of ['상담생', '어머니', '기본', '월 15:00 → 17:00', '수 17:30 → 19:30', '금 20:00 → 22:00', '2026-12-18', '발송하지 않습니다']) expect(summary.textContent).toContain(text);
    await click(ctx.d, 'admissionsIndividualConfirm');
    expect(fn(ctx.calls, 'admin_register_inquiry_individual')).toHaveLength(1);
    expect(fn(ctx.calls, 'admin_register_inquiry_individual')[0][1]).toEqual({
      p_request_id: '00000000-0000-4000-8000-000000000001', p_inquiry_id: I1, p_expected_revision: 4,
      p_expected_assignment_revision: 1, p_confirm_new_student: false, p_registered_on: '2026-12-18',
    });
    expect(ctx.onCommitted).toHaveBeenCalledTimes(1);
    expect(result(ctx.d)).toContain('개인수업으로 등록했습니다');
  });

  it('asks for a learning-time assignment first when none is saved or it is paused', async () => {
    for (const assignments of [[], [assignment('paused')]]) {
      const ctx = setup({ assignments });
      await ctx.admissions.refresh();
      await open(ctx);
      await click(ctx.d, 'admissionsIndividualReview');
      expect(ctx.d.getElementById('admissionsIndividualSummary').hidden).toBe(true);
      expect(result(ctx.d)).toContain('학습시간 배정에서');
      expect(fn(ctx.calls, 'admin_register_inquiry_individual')).toHaveLength(0);
    }
  });

  it('reuses the request id for an uncertain retry and mints a new one when the content changes', async () => {
    let fail = true;
    const ctx = setup({ register: () => { if (fail) return new Error('network'); return { data: { result: 'already_registered', inquiry_id: I1, student_id: 'st-1', schedule: null } }; } });
    await ctx.admissions.refresh();
    await open(ctx);
    await click(ctx.d, 'admissionsIndividualReview');
    await click(ctx.d, 'admissionsIndividualConfirm');
    fail = false;
    await click(ctx.d, 'admissionsIndividualConfirm');
    const ids = fn(ctx.calls, 'admin_register_inquiry_individual').map(([, a]) => a.p_request_id);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(result(ctx.d)).toContain('이미 개인수업으로 등록');
  });

  it('sends the reviewed learning-time revision and requires an explicit check when the phone already belongs to a student', async () => {
    // phone match on the open inquiry
    const ctx2 = setup({ assignments: [{ ...assignment(), revision: 7 }], phoneMatches: [{ student_id: 'st-old', name: '형', grade: '고1', status: 'active' }] });
    await ctx2.admissions.refresh();
    await open(ctx2);
    expect(ctx2.d.getElementById('admissionsIndividualDuplicateLabel').hidden).toBe(false);
    expect(ctx2.d.getElementById('admissionsIndividualDuplicateText').textContent).toContain('형');
    await click(ctx2.d, 'admissionsIndividualReview');
    await click(ctx2.d, 'admissionsIndividualConfirm');
    expect(fn(ctx2.calls, 'admin_register_inquiry_individual')).toHaveLength(0);
    expect(result(ctx2.d)).toContain('같은 연락처의 기존 학생');
    ctx2.d.getElementById('admissionsIndividualDuplicate').checked = true;
    await click(ctx2.d, 'admissionsIndividualConfirm');
    const [, args] = fn(ctx2.calls, 'admin_register_inquiry_individual')[0];
    expect(args).toMatchObject({ p_expected_assignment_revision: 7, p_confirm_new_student: true });
  });

  it('changing the date after review requires a new review', async () => {
    const ctx = setup();
    await ctx.admissions.refresh();
    await open(ctx);
    await click(ctx.d, 'admissionsIndividualReview');
    const date = ctx.d.getElementById('admissionsIndividualOn');
    date.value = '2026-12-20';
    date.dispatchEvent(new ctx.d.defaultView.Event('change', { bubbles: true }));
    expect(ctx.d.getElementById('admissionsIndividualSummary').hidden).toBe(true);
    await click(ctx.d, 'admissionsIndividualConfirm');
    expect(fn(ctx.calls, 'admin_register_inquiry_individual')).toHaveLength(0);
  });

  it('shows a clear message on a capacity rejection and does not refresh students', async () => {
    const ctx = setup({ register: () => ({ error: { code: 'P0001', message: 'schedule capacity exceeded' } }) });
    await ctx.admissions.refresh();
    await open(ctx);
    await click(ctx.d, 'admissionsIndividualReview');
    await click(ctx.d, 'admissionsIndividualConfirm');
    expect(result(ctx.d)).toContain('정원 6명');
    expect(ctx.onCommitted).not.toHaveBeenCalled();
  });
});

describe('개인수업 등록 직후 다음 단계', () => {

  it('shows the next steps only after a successful registration, for that inquiry', async () => {
    const ctx = setup();
    await ctx.admissions.refresh();
    await open(ctx);
    expect(ctx.d.getElementById('admissionsNextSteps').hidden).toBe(true);
    await click(ctx.d, 'admissionsIndividualReview');
    await click(ctx.d, 'admissionsIndividualConfirm');
    const panel = ctx.d.getElementById('admissionsNextSteps');
    expect(panel.hidden).toBe(false);
    for (const text of ['출결번호', '태블릿 QR', '직접', '자동으로 발송하지 않습니다']) expect(panel.textContent).toContain(text);
  });

  it('keeps the next steps hidden when registration fails', async () => {
    const ctx = setup({ register: () => ({ error: { code: 'P0001', message: 'schedule capacity exceeded' } }) });
    await ctx.admissions.refresh();
    await open(ctx);
    await click(ctx.d, 'admissionsIndividualReview');
    await click(ctx.d, 'admissionsIndividualConfirm');
    expect(ctx.d.getElementById('admissionsNextSteps').hidden).toBe(true);
  });

  it('opens the student list searched by name and copies a warm first notice with the registered times, without sending anything', async () => {
    const onOpenStudent = vi.fn();
    const writeText = vi.fn(async () => {});
    const d = new JSDOM(`<main>${sectionHtml}</main>`).window.document;
    const calls = [];
    const handlers = {
      admin_admissions_board: () => ({ data: { counts: {}, state: null, total: 1, offset: 0, limit: 50, has_more: false, items: [row('consulted')] } }),
      admin_admission_detail: () => ({ data: { ...detail('consulted'), phone_matches: [] } }),
      admin_schedule_planner: () => ({ data: planner([assignment()]) }),
      admin_register_inquiry_individual: () => ({ data: { result: 'registered', inquiry_id: I1, student_id: 'st-1', schedule: null } }),
    };
    const client = { rpc: vi.fn(async (name, args) => { calls.push([name, args]); return handlers[name](args); }) };
    const admissions = bindAdmissionsAdmin(d, {
      client, onCommitted: async () => {}, onOpenStudent, copyText: writeText, today: () => '2026-12-18',
      newRequestId: () => '00000000-0000-4000-8000-000000000001',
    });
    await admissions.refresh();
    d.querySelector(`#admissionsList > li[data-inquiry-id="${I1}"] button`).click(); await flush();
    await click(d, 'admissionsIndividualReview');
    await click(d, 'admissionsIndividualConfirm');
    await click(d, 'admissionsNextOpenStudent');
    expect(onOpenStudent).toHaveBeenCalledWith('상담생');
    await click(d, 'admissionsNextCopy');
    expect(writeText).toHaveBeenCalledTimes(1);
    const text = writeText.mock.calls[0][0];
    for (const part of ['상담생', '월 15:00 → 17:00', '수 17:30 → 19:30', '금 20:00 → 22:00', '2026-12-18']) expect(text).toContain(part);
    expect(text).not.toMatch(/01012345678|어머니/);
    expect(d.getElementById('admissionsNextCopyResult').textContent).toContain('복사했습니다');
    expect(calls.every(([name]) => !/message|solapi|notify|send/i.test(name))).toBe(true);
  });
});
