import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import {
  bindStudentOverview, isOverviewBackendMissing, isStudentPortalOverview, nextSessionText, overviewRows,
  NO_NEXT_SESSION_COPY, OVERVIEW_EMPTY_COPY, OVERVIEW_ERROR_COPY, OVERVIEW_PREPARING_COPY, OVERVIEW_UNLINKED_COPY,
} from '../src/portal/student-overview.js';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const html = read('student/index.html');
const css = read('src/portal/portal.css');
const studentJs = read('src/portal/student.js');
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const deferred = () => { let resolve; const promise = new Promise((a) => { resolve = a; }); return { promise, resolve }; };

const READY = Object.freeze({
  status: 'ready', as_of_date: '2099-11-20', from_date: '2099-10-24', window_days: 28,
  next_session: { starts_at: '2099-11-21T07:00:00+00:00', ends_at: '2099-11-21T08:30:00+00:00' },
  attendance: { eligible: 6, attended: 2, late: 1, absent: 1, excused: 1 },
  plans: { planned_days: 4, completed_days: 2 },
  redo: { confirmed: 1, total: 2 },
});
const clone = (patch = {}) => ({ ...structuredClone(READY), ...patch });

function setup(handler) {
  const { document } = new JSDOM(html).window;
  const calls = [];
  const client = { rpc: vi.fn(async (fn, args) => { calls.push([fn, args]); return typeof handler === 'function' ? handler(fn, args) : handler; }) };
  const ov = bindStudentOverview(document, { client, now: () => new Date('2099-11-20T03:00:00Z') });
  const $ = (id) => document.getElementById(id);
  return { document, $, client, calls, ov };
}

describe('student overview response contract', () => {
  it('accepts exactly the ready and unlinked shapes', () => {
    expect(isStudentPortalOverview(clone())).toBe(true);
    expect(isStudentPortalOverview(clone({ next_session: null }))).toBe(true);
    expect(isStudentPortalOverview({ status: 'unlinked' })).toBe(true);
  });

  const MALFORMED = {
    null: null, array: [], string: 'ready', 'unknown status': { status: 'preparing' }, 'unlinked + extra': { status: 'unlinked', student_id: 'x' },
    'extra top-level key': clone({ student_name: '김하나' }), 'missing key': (() => { const v = clone(); delete v.redo; return v; })(),
    'window not 28': clone({ window_days: 7 }), 'bad date': clone({ as_of_date: '2099/11/20' }), 'from after as_of': clone({ from_date: '2099-11-21' }),
    'session extra key': clone({ next_session: { ...READY.next_session, id: '00000000-0000-4000-8000-000000000001' } }),
    'session end before start': clone({ next_session: { starts_at: READY.next_session.ends_at, ends_at: READY.next_session.starts_at } }),
    'session bad time': clone({ next_session: { starts_at: 'soon', ends_at: READY.next_session.ends_at } }),
    'attendance string count': clone({ attendance: { ...READY.attendance, eligible: '6' } }),
    'attendance negative': clone({ attendance: { ...READY.attendance, absent: -1 } }),
    'attended > eligible': clone({ attendance: { eligible: 1, attended: 2, late: 0, absent: 0, excused: 0 } }),
    'late > attended': clone({ attendance: { eligible: 3, attended: 1, late: 2, absent: 0, excused: 0 } }),
    'outcomes > eligible': clone({ attendance: { eligible: 2, attended: 1, late: 0, absent: 1, excused: 1 } }),
    'attendance extra key': clone({ attendance: { ...READY.attendance, note: 'x' } }),
    'completed > planned': clone({ plans: { planned_days: 1, completed_days: 2 } }),
    'planned > 28': clone({ plans: { planned_days: 29, completed_days: 0 } }),
    'fractional plan': clone({ plans: { planned_days: 1.5, completed_days: 0 } }),
    'redo confirmed > total': clone({ redo: { confirmed: 3, total: 2 } }),
    'redo extra key': clone({ redo: { confirmed: 0, total: 0, titles: [] } }),
  };
  for (const [name, value] of Object.entries(MALFORMED)) {
    it(`rejects ${name}`, () => expect(isStudentPortalOverview(value)).toBe(false));
  }

  it('recognizes only the exact missing-RPC error as "preparing"', () => {
    expect(isOverviewBackendMissing({ code: 'PGRST202', message: 'Could not find the function public.student_portal_overview without parameters in the schema cache' })).toBe(true);
    expect(isOverviewBackendMissing({ code: '42883', message: 'function public.student_portal_overview() does not exist' })).toBe(true);
    for (const error of [
      { code: '42501', message: 'permission denied for function student_portal_overview' },
      { code: 'PGRST202', message: 'Could not find the function public.student_portal_overview_v2' },
      { code: '42883', message: 'function private.student_portal_overview() does not exist' },
      { code: '08006', message: 'network down' }, new TypeError('Failed to fetch'), null, { code: 'PGRST202' },
    ]) expect(isOverviewBackendMissing(error)).toBe(false);
  });

  it('formats the next lesson in KST and never turns empty denominators into rates', () => {
    expect(nextSessionText(READY.next_session, new Date('2099-11-20T03:00:00Z'))).toBe('11월 21일 (토) 16:00–17:30');
    expect(nextSessionText(READY.next_session, new Date('2099-11-21T07:10:00Z'))).toBe('진행 중 · 11월 21일 (토) 16:00–17:30');
    expect(nextSessionText(null)).toBe(NO_NEXT_SESSION_COPY);
    expect(overviewRows(READY)).toEqual([
      ['출석', '2 / 6회', '지각 1 · 결석 1 · 인정결석 1'],
      ['숙제·학습계획', '2 / 4일 완료', '계획한 날 중 선생님 확인까지 끝난 날'],
      ['재풀이', '1 / 2개 확인', '다시 푼 문제 중 선생님 확인을 마친 개수'],
    ]);
    const empty = clone({ attendance: { eligible: 0, attended: 0, late: 0, absent: 0, excused: 0 }, plans: { planned_days: 0, completed_days: 0 }, redo: { confirmed: 0, total: 0 } });
    for (const [, value, detail] of overviewRows(empty)) {
      expect(value).toBe(OVERVIEW_EMPTY_COPY);
      expect(detail).toBe('');
    }
    expect(JSON.stringify(overviewRows(empty))).not.toMatch(/0 \/ 0|0%/);
  });
});

describe('student overview rendering', () => {
  it('calls only the self-only RPC without arguments and renders the allowlisted summary', async () => {
    const ctx = setup({ data: clone() });
    await ctx.ov.load();
    expect(ctx.calls).toEqual([['student_portal_overview', undefined]]);
    expect(ctx.$('studentOverview').dataset.state).toBe('ready');
    expect(ctx.$('overviewContent').hidden).toBe(false);
    expect(ctx.$('overviewNextSession').textContent).toBe('11월 21일 (토) 16:00–17:30');
    expect(ctx.$('overviewWindow').textContent).toBe('최근 4주 (10월 24일부터)');
    const records = ctx.$('overviewRecords');
    expect([...records.querySelectorAll('dt')].map((n) => n.textContent)).toEqual(['출석', '숙제·학습계획', '재풀이']);
    expect(records.textContent).toContain('2 / 6회');
    expect(ctx.$('overviewStatus').textContent).toBe('');
  });

  it('shows the empty-record and no-lesson copy instead of zero rates', async () => {
    const ctx = setup({ data: clone({ next_session: null, attendance: { eligible: 0, attended: 0, late: 0, absent: 0, excused: 0 }, plans: { planned_days: 0, completed_days: 0 }, redo: { confirmed: 0, total: 0 } }) });
    await ctx.ov.load();
    expect(ctx.$('overviewNextSession').textContent).toBe('예정된 수업이 아직 없어요.');
    expect(ctx.$('overviewRecords').textContent.match(/기록이 쌓이면 표시돼요/g)).toHaveLength(3);
    expect(ctx.$('overviewRecords').textContent).not.toMatch(/0 \/ 0/);
  });

  it('explains an unlinked account without rendering any summary', async () => {
    const ctx = setup({ data: { status: 'unlinked' } });
    await ctx.ov.load();
    expect(ctx.$('studentOverview').dataset.state).toBe('unlinked');
    expect(ctx.$('overviewStatus').textContent).toBe(OVERVIEW_UNLINKED_COPY);
    expect(ctx.$('overviewContent').hidden).toBe(true);
    expect(ctx.$('overviewRecords').children).toHaveLength(0);
  });

  it('fails closed on malformed data: nothing from the payload is rendered', async () => {
    const ctx = setup({ data: clone({ student_name: 'LEAK-NAME', attendance: { ...READY.attendance } }) });
    await ctx.ov.load();
    expect(ctx.$('studentOverview').dataset.state).toBe('error');
    expect(ctx.$('overviewStatus').textContent).toBe(OVERVIEW_ERROR_COPY);
    expect(ctx.$('overviewContent').hidden).toBe(true);
    expect(ctx.document.body.textContent).not.toContain('LEAK-NAME');
    expect(ctx.$('overviewNextSession').textContent).toBe('');
  });

  it('keeps permission and network errors visible as errors, and only the exact missing RPC as preparing', async () => {
    for (const [response, state, copy] of [
      [{ error: { code: '42501', message: 'permission denied for function student_portal_overview' } }, 'error', OVERVIEW_ERROR_COPY],
      [{ error: { code: '08006', message: 'network down' } }, 'error', OVERVIEW_ERROR_COPY],
      [{ error: { code: 'PGRST202', message: 'Could not find the function public.student_portal_overview without parameters in the schema cache' } }, 'preparing', OVERVIEW_PREPARING_COPY],
    ]) {
      const ctx = setup(response);
      await ctx.ov.load();
      expect([response.error.code, ctx.$('studentOverview').dataset.state, ctx.$('overviewStatus').textContent]).toEqual([response.error.code, state, copy]);
    }
    const thrown = setup(() => { throw new TypeError('Failed to fetch'); });
    await thrown.ov.load();
    expect(thrown.$('studentOverview').dataset.state).toBe('error');
  });

  it('applies only the latest request; invalidate drops in-flight responses', async () => {
    const first = deferred();
    const second = deferred();
    const queue = [first.promise, second.promise];
    const ctx = setup(() => queue.shift());
    const a = ctx.ov.load();
    const b = ctx.ov.load();
    second.resolve({ data: clone({ plans: { planned_days: 3, completed_days: 3 } }) });
    await b;
    first.resolve({ data: clone({ plans: { planned_days: 1, completed_days: 0 } }) });
    await a;
    await flush();
    expect(ctx.$('overviewRecords').textContent).toContain('3 / 3일 완료');
    expect(ctx.$('overviewRecords').textContent).not.toContain('0 / 1일');

    const late = deferred();
    const ctx2 = setup(() => late.promise);
    const pending = ctx2.ov.load();
    ctx2.ov.invalidate();
    late.resolve({ data: clone() });
    await pending;
    expect(ctx2.$('studentOverview').dataset.state).toBe('idle');
    expect(ctx2.$('overviewContent').hidden).toBe(true);
    expect(ctx2.$('overviewNextSession').textContent).toBe('');

    const lateError = deferred();
    const ctx3 = setup(() => lateError.promise);
    const p3 = ctx3.ov.load();
    ctx3.ov.invalidate();
    lateError.resolve({ error: { code: '42501', message: 'permission denied' } });
    await p3;
    expect(ctx3.$('overviewStatus').textContent).toBe('');
  });
});

describe('student dashboard wiring and layout', () => {
  it('places next lesson and records right after the today hero, before the assignment groups', () => {
    const d = new JSDOM(html).window.document;
    const order = [...d.querySelectorAll('.student-hero, #studentOverview, .student-status-nav, #groupRedo')].map((n) => n.id || n.className);
    expect(order).toEqual(['student-hero', 'studentOverview', 'student-status-nav', 'groupRedo']);
    for (const id of ['studentOverview', 'overviewStatus', 'overviewContent', 'overviewNextSession', 'overviewRecords', 'overviewWindow']) {
      expect([id, (html.match(new RegExp(`id=${id}(?=[\\s>])`, 'g')) || []).length]).toEqual([id, 1]);
    }
    expect(d.getElementById('overviewContent').hidden).toBe(true);
    expect(d.getElementById('overviewStatus').getAttribute('role')).toBe('status');
    // Existing login, PIN and submission surfaces are untouched.
    for (const id of ['loginForm', 'pinChangeForm', 'groupOpen', 'groupReview', 'groupDone', 'viewerOverlay']) expect(d.getElementById(id)).not.toBeNull();
  });

  it('loads the overview after the dashboard renders and drops it on PIN change and logout', () => {
    expect(studentJs).toContain("import { bindStudentOverview } from './student-overview.js'");
    expect(studentJs).toMatch(/byId\('dashboard'\)\.hidden = false;\s*void overview\.load\(\);/);
    expect(studentJs).toMatch(/byId\('pinChange'\)\.hidden = false; overview\.invalidate\(\); return;/);
    expect(studentJs).toMatch(/addEventListener\('click', async \(\) => \{ overview\.invalidate\(\); await signOut\(\)/);
    // The overview never reads raw operational tables from the browser.
    const overviewJs = read('src/portal/student-overview.js');
    for (const banned of ['.from(', 'attendance_records', 'class_sessions', 'daily_learning_plan', 'profiles', 'innerHTML', 'localStorage']) expect([banned, overviewJs.includes(banned)]).toEqual([banned, false]);
  });

  it('keeps a one-column, overflow-safe Korean layout on narrow screens', () => {
    expect(css).toMatch(/\.student-overview\{[^}]*min-width:0[^}]*word-break:keep-all[^}]*overflow-wrap:anywhere/);
    expect(css).toMatch(/\.overview-grid\{[^}]*grid-template-columns:minmax\(0,\.8fr\) minmax\(0,1\.2fr\)/);
    expect(css).toMatch(/@media\(max-width:640px\)\{\.overview-grid\{grid-template-columns:1fr\}[^@]*\.overview-record\{grid-template-columns:1fr/);
  });
});
