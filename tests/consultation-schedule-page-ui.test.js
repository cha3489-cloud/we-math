import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { consultationCells } from './helpers/consultation-view-cells.js';

const root = resolve(import.meta.dirname, '..');
const pagePath = resolve(root, 'consultation-schedule/index.html');
const pageHtml = existsSync(pagePath) ? readFileSync(pagePath, 'utf8') : '';
const loadModule = async () => import('../src/portal/consultation-schedule-page.js');
const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

const INQ_A = '44444444-4444-4444-8444-444444444444';
const INQ_B = '55555555-5555-4555-8555-555555555555';
const REQ = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const end = (weekday, start, mode) => {
  const [h, m] = start.split(':').map(Number);
  const t = h * 60 + m + (mode === 'intensive' && weekday === 6 ? 180 : 120);
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
};
const candidateFor = (mode, slots, revision = 1, extra = {}) => ({
  revision, mode, editable: true, counted: true,
  slots: slots.map(({ weekday, start_time: s }) => ({ weekday, start_time: s, end_time: end(weekday, s, mode) })).sort((a, b) => a.weekday - b.weekday),
  ...extra,
});
const view = ({ candidate = null, cells = consultationCells({ '1@16:30': 'few', '2@18:00': 'full' }) } = {}) => ({
  data: { version: 'consultation_schedule_view.v1', cells, candidate }, error: null,
});
const BASIC = [{ weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '15:00' }, { weekday: 5, start_time: '15:00' }];

function setup(handlers = {}, { hash = `#inquiry=${INQ_A}` } = {}) {
  const dom = new JSDOM(pageHtml, { url: `https://example.test/consultation-schedule/${hash}` });
  const { window } = dom;
  const d = window.document;
  const calls = [];
  const replaceState = vi.spyOn(window.history, 'replaceState');
  const client = { rpc: vi.fn(async (fn, args) => {
    calls.push([fn, args]);
    const handler = handlers[fn];
    const next = Array.isArray(handler) ? (handler.length > 1 ? handler.shift() : handler[0]) : handler;
    if (typeof next === 'function') return next(args, calls);
    return next ?? { data: null, error: { message: 'unexpected' } };
  }) };
  let n = 0;
  return { dom, window, d, calls, client, replaceState, newRequestId: () => REQ(n += 1) };
}
async function boot(handlers, options) {
  const ctx = setup(handlers, options);
  const { bindConsultationSchedulePage } = await loadModule();
  ctx.page = bindConsultationSchedulePage(ctx.d, { client: ctx.client, window: ctx.window, newRequestId: ctx.newRequestId });
  await flush();
  return ctx;
}
const cell = (d, weekday, time) => d.querySelector(`#consultBody button[data-weekday="${weekday}"][data-time="${time}"]`);
const click = async (node) => { node.click(); await flush(); };
const text = (d, id) => d.getElementById(id).textContent;
const viewCalls = (calls) => calls.filter(([fn]) => fn === 'consultation_schedule_view_v1');
const saveCalls = (calls) => calls.filter(([fn]) => fn === 'consultation_save_candidate_v1');
const pick = async (d, slots) => { for (const s of slots) await click(cell(d, s.weekday, s.start_time)); };
const fireHash = (window, newURL) => window.dispatchEvent(new window.HashChangeEvent('hashchange', { newURL, oldURL: window.location.href }));

describe('consultation page shell', () => {
  it('is a separate privacy-minimized production entry with touch/mobile CSS', () => {
    expect(pageHtml).not.toBe('');
    const d = new JSDOM(pageHtml).window.document;
    expect(d.querySelector('script[type=module]').getAttribute('src')).toBe('/src/consultation-schedule/main.js');
    expect(d.querySelector('meta[name=robots]').getAttribute('content')).toContain('noindex');
    expect(d.querySelector('meta[name=referrer]').getAttribute('content')).toBe('no-referrer');
    expect(d.querySelector('meta[name=viewport]').getAttribute('content')).toContain('width=device-width');
    for (const selector of ['[data-admin-view]', '#adminNav', '#scheduleStudentChips', 'form', 'input[type=password]', 'input[type=text]', 'textarea']) {
      expect(d.querySelector(selector), selector).toBeNull();
    }
    expect(d.querySelector('.consult-table-scroll > table#consultTable')).not.toBeNull();
    expect(d.querySelector('.consult-scroll-hint')?.textContent).toContain('목·금·토');
    const vite = readFileSync(resolve(root, 'vite.config.js'), 'utf8');
    expect(vite).toContain("consultationSchedule: resolve(import.meta.dirname, 'consultation-schedule/index.html')");
    const generated = vite.match(/generated-vite-input:[^\n]*:start[\s\S]*?generated-vite-input:[^\n]*:end/g) ?? [];
    for (const block of generated) expect(block).not.toContain('consultation-schedule');
    const css = readFileSync(resolve(root, 'src/portal/consultation-schedule-page.css'), 'utf8');
    expect(css).toMatch(/\.consult-cell\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/touch-action:\s*manipulation/);
    expect(css).toMatch(/@media \(max-width:\s*480px\)/);
    expect(css).toMatch(/overflow-x:\s*auto/);
    const headers = readFileSync(resolve(root, 'public/_headers'), 'utf8');
    expect(headers).toMatch(/\/consultation-schedule\/\*\n\s+Cache-Control: no-store\n\s+Referrer-Policy: no-referrer\n\s+X-Robots-Tag: noindex, nofollow/);
    const main = readFileSync(resolve(root, 'src/consultation-schedule/main.js'), 'utf8');
    expect(main).toContain("from '../portal/client.js'");
    expect(main).toContain('bindConsultationSchedulePage(document');
  });

  it('page sources never touch sessionStorage, localStorage, cookies or the query string', () => {
    for (const file of ['src/consultation-schedule/main.js', 'src/portal/consultation-schedule-page.js', 'src/portal/consultation-schedule-view.js', 'consultation-schedule/index.html']) {
      const source = readFileSync(resolve(root, file), 'utf8');
      for (const banned of ['sessionStorage', 'localStorage', 'document.cookie', 'location.search', 'URLSearchParams', 'indexedDB']) {
        expect(source, `${file}: ${banned}`).not.toContain(banned);
      }
    }
  });
});

describe('consultation target handoff', () => {
  it('erases the fragment before the first RPC resolves and loads only the selected inquiry', async () => {
    const pending = deferred();
    const ctx = setup({ consultation_schedule_view_v1: () => pending.promise });
    const { bindConsultationSchedulePage } = await loadModule();
    bindConsultationSchedulePage(ctx.d, { client: ctx.client, window: ctx.window, newRequestId: ctx.newRequestId });
    expect(ctx.window.location.hash).toBe('');
    expect(ctx.window.location.href).toBe('https://example.test/consultation-schedule/');
    expect(ctx.replaceState).toHaveBeenCalledTimes(1);
    expect(ctx.calls).toEqual([['consultation_schedule_view_v1', { p_inquiry_id: INQ_A }]]);
    pending.resolve(view());
    await flush();
    expect(cell(ctx.d, 1, '15:00')).not.toBeNull();
    expect(ctx.window.localStorage.length).toBe(0);
    expect(ctx.window.sessionStorage.length).toBe(0);
    expect(ctx.d.cookie).toBe('');
  });

  it('without a valid fragment shows no target, makes no RPC call and renders no grid', async () => {
    for (const hash of ['', '?name=secret', `#inquiry=${INQ_A}&name=x`, '#inquiry=nope']) {
      const ctx = await boot({ consultation_schedule_view_v1: view() }, { hash });
      expect(ctx.calls).toEqual([]);
      expect(ctx.window.location.hash).toBe('');
      expect(ctx.window.location.href).toBe('https://example.test/consultation-schedule/');
      expect(ctx.d.getElementById('consultNoTarget').hidden).toBe(false);
      expect(ctx.d.getElementById('consultPlanner').hidden).toBe(true);
      expect(ctx.d.querySelectorAll('#consultBody button')).toHaveLength(0);
    }
  });

  it('an emptied fragment closes authority synchronously and drops the in-flight response', async () => {
    const pending = deferred();
    const ctx = await boot({ consultation_schedule_view_v1: [view(), () => pending.promise] });
    await pick(ctx.d, BASIC);
    expect(ctx.d.getElementById('consultSave').disabled).toBe(false);
    ctx.window.location.hash = `#inquiry=${INQ_B}`;
    fireHash(ctx.window, `https://example.test/consultation-schedule/#inquiry=${INQ_B}`);
    expect(ctx.window.location.hash).toBe('');
    fireHash(ctx.window, 'https://example.test/consultation-schedule/');
    expect(ctx.d.getElementById('consultNoTarget').hidden).toBe(false);
    expect(ctx.d.getElementById('consultPlanner').hidden).toBe(true);
    expect(ctx.d.querySelectorAll('#consultBody button')).toHaveLength(0);
    expect(ctx.d.getElementById('consultSave').disabled).toBe(true);
    pending.resolve(view({ candidate: candidateFor('basic', BASIC) }));
    await flush();
    expect(ctx.d.querySelectorAll('#consultBody button')).toHaveLength(0);
  });

  it('a new entry discards the previous target, selection and a stale response', async () => {
    const slowA = deferred();
    const ctx = await boot({ consultation_schedule_view_v1: [view(), () => slowA.promise, view({ candidate: candidateFor('intensive', [{ weekday: 2, start_time: '15:00' }, { weekday: 4, start_time: '15:00' }, { weekday: 6, start_time: '11:00' }]) })] });
    await pick(ctx.d, BASIC.slice(0, 2));
    // Re-entry for A (slow) then for B before A answers.
    ctx.window.location.hash = `#inquiry=${INQ_A}`;
    fireHash(ctx.window, `https://example.test/consultation-schedule/#inquiry=${INQ_A}`);
    ctx.window.location.hash = `#inquiry=${INQ_B}`;
    fireHash(ctx.window, `https://example.test/consultation-schedule/#inquiry=${INQ_B}`);
    await flush();
    slowA.resolve(view({ candidate: candidateFor('basic', BASIC) }));
    await flush();
    expect(viewCalls(ctx.calls).map(([, a]) => a.p_inquiry_id)).toEqual([INQ_A, INQ_A, INQ_B]);
    expect([...ctx.d.querySelectorAll('input[name=consultMode]')].find((r) => r.checked).value).toBe('intensive');
    expect(cell(ctx.d, 1, '15:00').getAttribute('aria-pressed')).toBe('false');
    expect(cell(ctx.d, 6, '11:00').getAttribute('aria-pressed')).toBe('true');
  });

  it('pagehide wipes everything and a bfcache restore never resurrects the target', async () => {
    const ctx = await boot({ consultation_schedule_view_v1: view({ candidate: candidateFor('basic', BASIC) }) });
    expect(cell(ctx.d, 1, '15:00').getAttribute('aria-pressed')).toBe('true');
    ctx.window.dispatchEvent(new ctx.window.PageTransitionEvent('pagehide', { persisted: true }));
    expect(ctx.d.querySelectorAll('#consultBody button')).toHaveLength(0);
    expect(text(ctx.d, 'consultSelected')).toBe('');
    ctx.window.dispatchEvent(new ctx.window.PageTransitionEvent('pageshow', { persisted: true }));
    await flush();
    expect(viewCalls(ctx.calls)).toHaveLength(1);
    expect(ctx.d.getElementById('consultNoTarget').hidden).toBe(false);
  });

  it('a malformed or denied view closes the page instead of rendering', async () => {
    for (const response of [
      { data: { ...view().data, extra: 1 }, error: null },
      { data: { ...view().data, cells: consultationCells().slice(1) }, error: null },
      { data: { ...view().data, cells: consultationCells().map((c, i) => (i ? c : { ...c, student_name: '홍길동' })) }, error: null },
      { data: null, error: { message: 'admin required', code: '42501' } },
      { data: null, error: { message: 'consultation target unavailable' } },
    ]) {
      const ctx = await boot({ consultation_schedule_view_v1: response });
      expect(ctx.d.querySelectorAll('#consultBody button')).toHaveLength(0);
      expect(ctx.d.getElementById('consultSummary').hidden).toBe(true);
      expect(text(ctx.d, 'consultError')).not.toBe('');
    }
  });
});

describe('consultation grid', () => {
  it('shows only coarse availability words and disables full starts', async () => {
    const ctx = await boot({ consultation_schedule_view_v1: view() });
    expect(cell(ctx.d, 1, '17:00').textContent).toBe('가능');
    expect(cell(ctx.d, 1, '15:00').textContent).toBe('마감 임박');
    expect(cell(ctx.d, 2, '16:30').textContent).toBe('마감');
    expect(cell(ctx.d, 2, '16:30').disabled).toBe(true);
    expect(cell(ctx.d, 1, '20:30')).toBeNull();
    expect(cell(ctx.d, 6, '17:00')).not.toBeNull();
    expect(cell(ctx.d, 6, '17:30')).toBeNull();
    // Nothing but times, availability words and '–' placeholders is rendered in the grid.
    for (const node of ctx.d.querySelectorAll('#consultBody th, #consultBody td')) {
      expect(node.textContent).toMatch(/^(\d{2}:\d{2}|가능|마감 임박|마감|확인 불가|–)$/);
    }
  });

  it('basic needs three distinct weekdays; intensive needs two weekdays plus Saturday', async () => {
    const ctx = await boot({ consultation_schedule_view_v1: view() });
    await pick(ctx.d, BASIC.slice(0, 2));
    expect(ctx.d.getElementById('consultSave').disabled).toBe(true);
    await click(cell(ctx.d, 6, '11:00'));
    expect(cell(ctx.d, 6, '11:00').getAttribute('aria-pressed')).toBe('false');
    await click(cell(ctx.d, 5, '15:00'));
    expect(ctx.d.getElementById('consultSave').disabled).toBe(false);
    const intensive = ctx.d.querySelector('input[name=consultMode][value=intensive]');
    intensive.checked = true;
    intensive.dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
    await flush();
    expect(text(ctx.d, 'consultDraftStatus')).toContain('금 15:00');
    expect(ctx.d.getElementById('consultSave').disabled).toBe(true);
    await click(cell(ctx.d, 6, '17:00'));
    expect(text(ctx.d, 'consultSelected')).toContain('토 17:00 → 20:00');
    expect(ctx.d.getElementById('consultSave').disabled).toBe(false);
  });

  it('keeps keyboard focus on the same cell after it is selected and re-rendered', async () => {
    const ctx = await boot({ consultation_schedule_view_v1: view() });
    cell(ctx.d, 3, '17:00').focus();
    await click(cell(ctx.d, 3, '17:00'));
    expect(ctx.d.activeElement).toBe(cell(ctx.d, 3, '17:00'));
    expect(ctx.d.activeElement.getAttribute('aria-pressed')).toBe('true');
  });

  it('arrow keys move between start cells and skip disabled ones', async () => {
    // 1@17:00 full disables the 15:30, 16:00, 16:30 and 17:00 starts (their 120-minute intervals cover 17:00).
    const ctx = await boot({ consultation_schedule_view_v1: view({ cells: consultationCells({ '2@15:00': 'full', '3@15:00': 'full', '1@17:00': 'full' }) }) });
    const key = (node, k) => node.dispatchEvent(new ctx.window.KeyboardEvent('keydown', { key: k, bubbles: true }));
    expect(['15:30', '16:00', '16:30', '17:00'].map((t) => cell(ctx.d, 1, t).disabled)).toEqual([true, true, true, true]);
    cell(ctx.d, 1, '15:00').focus();
    key(cell(ctx.d, 1, '15:00'), 'ArrowRight');
    expect(ctx.d.activeElement).toBe(cell(ctx.d, 4, '15:00'));
    key(ctx.d.activeElement, 'ArrowLeft');
    expect(ctx.d.activeElement).toBe(cell(ctx.d, 1, '15:00'));
    key(ctx.d.activeElement, 'ArrowDown');
    expect(ctx.d.activeElement).toBe(cell(ctx.d, 1, '17:30'));
    key(ctx.d.activeElement, 'ArrowUp');
    expect(ctx.d.activeElement).toBe(cell(ctx.d, 1, '15:00'));
  });

  it('an operator decision is shown read-only', async () => {
    const ctx = await boot({ consultation_schedule_view_v1: view({ candidate: candidateFor('basic', BASIC, 3, { editable: false }) }) });
    expect([...ctx.d.querySelectorAll('#consultBody button')].every((b) => b.disabled)).toBe(true);
    expect(ctx.d.getElementById('consultSave').disabled).toBe(true);
    expect(text(ctx.d, 'consultDraftStatus')).toContain('바꿀 수 없습니다');
  });
});

describe('saving a consultation candidate', () => {
  const saved = (slots, revision = 1, mode = 'basic') => ({
    data: { version: 'consultation_schedule_view.v1', result: 'saved', candidate: candidateFor(mode, slots, revision) }, error: null,
  });

  it('sends the exact narrow payload, then reloads the server truth', async () => {
    const ctx = await boot({ consultation_schedule_view_v1: [view(), view({ candidate: candidateFor('basic', BASIC) })], consultation_save_candidate_v1: saved(BASIC) });
    await pick(ctx.d, BASIC);
    await click(ctx.d.getElementById('consultSave'));
    expect(saveCalls(ctx.calls)).toEqual([['consultation_save_candidate_v1', {
      p_request_id: REQ(1), p_inquiry_id: INQ_A, p_expected_revision: 0, p_mode: 'basic', p_slots: BASIC,
    }]]);
    expect(viewCalls(ctx.calls)).toHaveLength(2);
    expect(text(ctx.d, 'consultResult')).toContain('상담 후보로 저장했습니다');
    expect(text(ctx.d, 'consultResult')).toContain('확정 일정이 아닙니다');
  });

  it('reconciles an uncertain save by the reloaded candidate', async () => {
    const ctx = await boot({
      consultation_schedule_view_v1: [view(), view({ candidate: candidateFor('basic', BASIC) })],
      consultation_save_candidate_v1: { data: { result: 'saved' }, error: null },
    });
    await pick(ctx.d, BASIC);
    await click(ctx.d.getElementById('consultSave'));
    expect(text(ctx.d, 'consultResult')).toContain('확인했습니다');
    expect(text(ctx.d, 'consultError')).toBe('');
  });

  it('does not publish success when the canonical reload has already replaced the saved candidate', async () => {
    const replacement = candidateFor('basic', [{ weekday: 2, start_time: '15:00' }, { weekday: 3, start_time: '15:00' }, { weekday: 4, start_time: '15:00' }], 2);
    const ctx = await boot({
      consultation_schedule_view_v1: [view(), view({ candidate: replacement })],
      consultation_save_candidate_v1: saved(BASIC),
    });
    await pick(ctx.d, BASIC);
    await click(ctx.d.getElementById('consultSave'));
    expect(text(ctx.d, 'consultResult')).toBe('');
    expect(text(ctx.d, 'consultError')).toContain('다른 기기에서');
    expect(cell(ctx.d, 1, '15:00').getAttribute('aria-pressed')).toBe('false');
    expect(cell(ctx.d, 2, '15:00').getAttribute('aria-pressed')).toBe('true');
  });

  it('does not publish success or retire the request id when canonical reload fails after a valid envelope', async () => {
    const ctx = await boot({
      consultation_schedule_view_v1: [view(), { data: null, error: { message: 'Failed to fetch' } }, view({ candidate: candidateFor('basic', BASIC) })],
      consultation_save_candidate_v1: [saved(BASIC), saved(BASIC)],
    });
    await pick(ctx.d, BASIC);
    await click(ctx.d.getElementById('consultSave'));
    expect(text(ctx.d, 'consultResult')).toBe('');
    expect(text(ctx.d, 'consultError')).toContain('저장 결과 확인 필요');
    await click(ctx.d.getElementById('consultSave'));
    expect(saveCalls(ctx.calls).map(([, a]) => a.p_request_id)).toEqual([REQ(1), REQ(1)]);
    expect(text(ctx.d, 'consultResult')).toContain('상담 후보로 저장했습니다');
  });

  it('keeps the request id for a same-payload retry after an unconfirmed save, and mints a new one when the payload changes', async () => {
    const ctx = await boot({
      consultation_schedule_view_v1: view(),
      consultation_save_candidate_v1: [{ data: null, error: { message: 'Failed to fetch' } }, { data: null, error: { message: 'Failed to fetch' } }, { data: null, error: { message: 'Failed to fetch' } }],
    });
    await pick(ctx.d, BASIC);
    await click(ctx.d.getElementById('consultSave'));
    expect(text(ctx.d, 'consultError')).toContain('저장 결과 확인 필요');
    expect(cell(ctx.d, 1, '15:00').getAttribute('aria-pressed')).toBe('true');
    await click(ctx.d.getElementById('consultSave'));
    await click(cell(ctx.d, 5, '17:00'));
    await click(ctx.d.getElementById('consultSave'));
    expect(saveCalls(ctx.calls).map(([, a]) => a.p_request_id)).toEqual([REQ(1), REQ(1), REQ(2)]);
  });

  it('a definite capacity rejection keeps the draft; a CAS rejection resets to the server candidate', async () => {
    const server = candidateFor('basic', [{ weekday: 2, start_time: '15:00' }, { weekday: 3, start_time: '15:00' }, { weekday: 4, start_time: '15:00' }], 4);
    const ctx = await boot({
      consultation_schedule_view_v1: [view(), view(), view({ candidate: server })],
      consultation_save_candidate_v1: [{ data: null, error: { message: 'schedule capacity exceeded' } }, { data: null, error: { message: 'consultation candidate changed' } }],
    });
    await pick(ctx.d, BASIC);
    await click(ctx.d.getElementById('consultSave'));
    expect(text(ctx.d, 'consultError')).toContain('정원');
    expect(cell(ctx.d, 1, '15:00').getAttribute('aria-pressed')).toBe('true');
    await click(ctx.d.getElementById('consultSave'));
    expect(text(ctx.d, 'consultError')).toContain('다른 기기에서');
    expect(cell(ctx.d, 1, '15:00').getAttribute('aria-pressed')).toBe('false');
    expect(cell(ctx.d, 2, '15:00').getAttribute('aria-pressed')).toBe('true');
    // Definite answers retire their request ids: both saves used fresh ids.
    expect(saveCalls(ctx.calls).map(([, a]) => a.p_request_id)).toEqual([REQ(1), REQ(2)]);
  });

  it('locks while saving and drops a late save response after the consultation is closed', async () => {
    const slow = deferred();
    const ctx = await boot({ consultation_schedule_view_v1: view(), consultation_save_candidate_v1: () => slow.promise });
    await pick(ctx.d, BASIC);
    await click(ctx.d.getElementById('consultSave'));
    expect(ctx.d.getElementById('consultSave').disabled).toBe(true);
    expect(cell(ctx.d, 2, '15:00').disabled).toBe(true);
    fireHash(ctx.window, 'https://example.test/consultation-schedule/');
    slow.resolve(saved(BASIC));
    await flush();
    expect(viewCalls(ctx.calls)).toHaveLength(1);
    expect(text(ctx.d, 'consultResult')).toBe('');
    expect(ctx.d.querySelectorAll('#consultBody button')).toHaveLength(0);
  });
});
