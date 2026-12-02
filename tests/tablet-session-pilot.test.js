import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { createSessionPilotController } from '../src/tablet/session-pilot-view.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'tablet/index.html'), 'utf8');
const sectionHtml = html.slice(html.indexOf('<section id=sessionPilot'), html.indexOf('</section>', html.indexOf('<section id=sessionPilot')) + '</section>'.length);

const doc = () => new JSDOM(`<main>${sectionHtml}<h2 id=todayPlanTitle tabindex=-1>오늘 학습 순서</h2></main>`).window.document;
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const flush = () => new Promise((r) => setTimeout(r, 0));
const where = (el) => (el ? [el.tagName, el.id, el.className, el.closest?.('li')?.dataset.studentName ?? ''].join('|') : 'null');

const ready = (patch = {}) => ({ enabled: true, status: 'ready', lesson_date: '2099-11-18', plan: { state: 'ready', revision: 3 }, checkin: null, checkout: null, ...patch });
const CHECKIN_ROW = { id: 'c1', homework_status: 'partial', first_focus: 'stuck_problem', caution: 'first_line', plan_response: 'confirm', problem_refs: '7' };

function setup({ today = [{ data: ready() }], checkin = [{ data: { result: 'submitted', checkin_id: 'c1' } }], checkout = [{ data: { result: 'submitted' } }], user = 'u1' } = {}) {
  const d = doc();
  let n = 0;
  const loadToday = vi.fn(async () => { const next = today.length > 1 ? today.shift() : today[0]; if (next instanceof Error) throw next; return typeof next === 'function' ? next() : next; });
  const submitCheckin = vi.fn(async () => { const next = checkin.length > 1 ? checkin.shift() : checkin[0]; return typeof next === 'function' ? next() : next; });
  const submitCheckout = vi.fn(async () => { const next = checkout.length > 1 ? checkout.shift() : checkout[0]; return typeof next === 'function' ? next() : next; });
  const onContinue = vi.fn();
  const state = { user };
  let clock = 1_000_000;
  const controller = createSessionPilotController(d, {
    loadToday, submitCheckin, submitCheckout, onContinue,
    currentUser: () => state.user,
    newRequestId: () => `req-${++n}`,
    now: () => clock,
  });
  return { d, controller, loadToday, submitCheckin, submitCheckout, onContinue, state, tick: (ms) => { clock += ms; } };
}
const pick = (d, group, value) => {
  const input = d.querySelector(`input[name="pilot-${group}"][value="${value}"]`);
  input.checked = true;
  input.dispatchEvent(new d.defaultView.Event('change', { bubbles: true }));
};
const submitForm = (d, id) => d.getElementById(id).dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
const status = (d) => d.getElementById('sessionPilotStatus').textContent;

describe('tablet session pilot check-in', () => {
  it('stays hidden while the pilot is OFF, the account is unlinked, or the backend is not deployed', async () => {
    for (const today of [[{ data: { enabled: false } }], [{ data: { enabled: true, status: 'unlinked' } }], [{ error: { code: 'PGRST202', message: 'Could not find the function public.student_session_pilot_today without parameters' } }]]) {
      const { d, controller } = setup({ today });
      await controller.load();
      expect(d.getElementById('sessionPilot').hidden).toBe(true);
    }
  });

  it('renders accessible tap groups (radio fieldsets) and the plan group only for a published plan', async () => {
    const { d, controller } = setup();
    await controller.load();
    expect(d.getElementById('sessionPilot').hidden).toBe(false);
    const legends = [...d.querySelectorAll('#sessionPilotCheckinGroups fieldset legend')].map((l) => l.textContent);
    expect(legends).toEqual(['숙제는 어디까지 했나요?', '오늘 제일 먼저 할 것', '오늘 조심할 것', '오늘 계획 확인']);
    expect(d.querySelectorAll('input[type=radio][name="pilot-homework"]')).toHaveLength(3);
    for (const input of d.querySelectorAll('#sessionPilotCheckinGroups input')) expect(input.closest('label')).not.toBeNull();
    const none = setup({ today: [{ data: ready({ plan: { state: 'none' } }) }] });
    await none.controller.load();
    expect(none.d.querySelector('input[name="pilot-plan"]')).toBeNull();
  });

  it('names missing taps, focuses the first one, and sends nothing', async () => {
    const { d, controller, submitCheckin } = setup();
    await controller.load();
    pick(d, 'homework', 'partial');
    submitForm(d, 'sessionPilotCheckin');
    await flush();
    expect(submitCheckin).not.toHaveBeenCalled();
    expect(status(d)).toBe('아직 고르지 않았어요: 오늘 제일 먼저 할 것, 오늘 조심할 것, 오늘 계획 확인');
    expect(d.activeElement).toBe(d.querySelector('input[name="pilot-focus"]'));
  });

  it('submits once with the captured request id and plan revision, then continues to the plan', async () => {
    const { d, controller, submitCheckin, onContinue, tick } = setup({ today: [{ data: ready() }, { data: ready({ checkin: CHECKIN_ROW }) }] });
    await controller.load();
    tick(45_000);
    pick(d, 'homework', 'partial'); pick(d, 'focus', 'stuck_problem'); pick(d, 'caution', 'first_line'); pick(d, 'plan', 'confirm');
    d.getElementById('sessionPilotRefs').value = ' 7 ';
    submitForm(d, 'sessionPilotCheckin');
    submitForm(d, 'sessionPilotCheckin'); // double tap while in flight
    await flush(); await flush();
    expect(submitCheckin).toHaveBeenCalledTimes(1);
    expect(submitCheckin.mock.calls[0][0]).toEqual({
      p_request_id: 'req-1', p_homework_status: 'partial', p_first_focus: 'stuck_problem', p_caution: 'first_line',
      p_plan_revision: 3, p_plan_response: 'confirm', p_problem_refs: '7', p_client_reported_duration_seconds: 45,
    });
    expect(d.getElementById('sessionPilotCheckin').hidden).toBe(true);
    expect(d.getElementById('sessionPilotDone').hidden).toBe(false);
    expect(d.getElementById('sessionPilotSummary').textContent).toBe('숙제 일부 했어요 · 먼저: 막힌 문제(7) · 주의: 첫 줄 쓰기');
    expect(status(d)).toBe('체크 완료! 아래 오늘 학습 순서대로 시작하고, 매쓰플랫은 위 버튼으로 열어요.');
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('reuses the same request id when retrying after a network failure', async () => {
    const { d, controller, submitCheckin } = setup({ checkin: [{ error: { message: 'Failed to fetch' } }, { data: { result: 'already_submitted' } }], today: [{ data: ready() }, { data: ready() }, { data: ready({ checkin: CHECKIN_ROW }) }] });
    await controller.load();
    pick(d, 'homework', 'partial'); pick(d, 'focus', 'stuck_problem'); pick(d, 'caution', 'first_line'); pick(d, 'plan', 'confirm');
    submitForm(d, 'sessionPilotCheckin');
    await flush(); await flush();
    expect(status(d)).toBe('저장하지 못했어요. 다시 눌러 주세요.');
    expect(d.getElementById('sessionPilotCheckinSubmit').disabled).toBe(false);
    submitForm(d, 'sessionPilotCheckin');
    await flush(); await flush();
    expect(submitCheckin.mock.calls.map((c) => c[0].p_request_id)).toEqual(['req-1', 'req-1']);
  });

  it('tells the truth when the check-in committed but the refresh failed', async () => {
    const { d, controller, onContinue } = setup({ today: [{ data: ready() }, new Error('offline')] });
    await controller.load();
    pick(d, 'homework', 'complete'); pick(d, 'focus', 'new_progress'); pick(d, 'caution', 'redo'); pick(d, 'plan', 'confirm');
    submitForm(d, 'sessionPilotCheckin');
    await flush(); await flush();
    expect(status(d)).toBe('체크는 저장됐어요. 화면을 새로 고치지 못했으니 잠시 뒤 다시 열어 주세요.');
    expect(d.getElementById('sessionPilotCheckin').hidden).toBe(true);
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('clears the stale plan answer and reloads when the plan revision changed', async () => {
    const { d, controller, submitCheckin } = setup({
      today: [{ data: ready() }, { data: ready({ plan: { state: 'ready', revision: 4 } }) }],
      checkin: [{ error: { code: '40001', message: 'plan revision changed' } }],
    });
    await controller.load();
    pick(d, 'homework', 'partial'); pick(d, 'focus', 'concept'); pick(d, 'caution', 'redo'); pick(d, 'plan', 'confirm');
    submitForm(d, 'sessionPilotCheckin');
    await flush(); await flush();
    expect(status(d)).toBe('선생님이 계획을 방금 바꿨어요. 바뀐 계획을 확인하고 다시 눌러 주세요.');
    expect(d.querySelector('input[name="pilot-plan"]:checked')).toBeNull();
    expect(d.querySelector('input[name="pilot-focus"]:checked').value).toBe('concept');
    expect(submitCheckin).toHaveBeenCalledTimes(1);
  });

  it('publishes only the latest load and ignores responses for a signed-out student', async () => {
    const slow = deferred();
    const { d, controller, state } = setup({ today: [() => slow.promise, { data: ready({ plan: { state: 'none' } }) }] });
    const first = controller.load();
    await controller.load();
    slow.resolve({ data: ready() });
    await first;
    expect(d.querySelector('input[name="pilot-plan"]')).toBeNull();

    const late = deferred();
    const other = setup({ today: [() => late.promise] });
    const pending = other.controller.load();
    other.controller.reset();
    other.state.user = 'u2';
    late.resolve({ data: ready() });
    await pending;
    expect(other.d.getElementById('sessionPilot').hidden).toBe(true);
    expect(other.d.querySelectorAll('#sessionPilotCheckinGroups input')).toHaveLength(0);
    expect(state.user).toBe('u1');
  });

  it('drops a submit result that resolves after logout', async () => {
    const late = deferred();
    const { d, controller, onContinue } = setup({ checkin: [() => late.promise] });
    await controller.load();
    pick(d, 'homework', 'complete'); pick(d, 'focus', 'new_progress'); pick(d, 'caution', 'redo'); pick(d, 'plan', 'confirm');
    submitForm(d, 'sessionPilotCheckin');
    controller.reset();
    late.resolve({ data: { result: 'submitted' } });
    await flush(); await flush();
    expect(onContinue).not.toHaveBeenCalled();
    expect(status(d)).toBe('');
    expect(d.getElementById('sessionPilot').hidden).toBe(true);
  });
});

describe('tablet session pilot checkout', () => {
  it('opens the checkout taps after check-in and records goal, redo and next problems', async () => {
    const { d, controller, submitCheckout } = setup({ today: [{ data: ready({ checkin: CHECKIN_ROW }) }, { data: ready({ checkin: CHECKIN_ROW, checkout: { goal_status: 'partial', redo_result: 'needs_help', next_problem_refs: '12' } }) }] });
    await controller.load();
    expect(d.getElementById('sessionPilotCheckout').hidden).toBe(true);
    d.getElementById('sessionPilotCheckoutOpen').click();
    expect(d.getElementById('sessionPilotCheckout').hidden).toBe(false);
    expect(d.activeElement).toBe(d.querySelector('input[name="pilot-goal"]'));
    pick(d, 'goal', 'partial'); pick(d, 'redo', 'needs_help');
    d.getElementById('sessionPilotNextRefs').value = '12';
    submitForm(d, 'sessionPilotCheckout');
    await flush(); await flush();
    expect(submitCheckout.mock.calls[0][0]).toEqual({ p_request_id: 'req-1', p_goal_status: 'partial', p_redo_result: 'needs_help', p_next_problem_refs: '12' });
    expect(d.getElementById('sessionPilotCheckout').hidden).toBe(true);
    expect(d.getElementById('sessionPilotCheckoutOpen').hidden).toBe(true);
    expect(d.getElementById('sessionPilotSummary').textContent).toBe('오늘 수업 체크 완료 · 목표 일부 했어요 · 재풀이 도움이 필요해요 · 다음: 12');
  });

  const completeCheckout = async (d) => {
    d.getElementById('sessionPilotCheckoutOpen').click();
    d.getElementById('sessionPilotCheckoutSubmit').focus();
    pick(d, 'goal', 'complete'); pick(d, 'redo', 'none');
    d.getElementById('sessionPilotCheckoutSubmit').focus();
    submitForm(d, 'sessionPilotCheckout');
    await flush(); await flush();
  };

  it('moves focus from the now-hidden checkout form to the visible checkout summary', async () => {
    const { d, controller } = setup({ today: [{ data: ready({ checkin: CHECKIN_ROW }) }, { data: ready({ checkin: CHECKIN_ROW, checkout: { goal_status: 'complete', redo_result: 'none', next_problem_refs: null } }) }] });
    await controller.load();
    await completeCheckout(d);
    const summary = d.getElementById('sessionPilotSummary');
    expect(d.getElementById('sessionPilotCheckout').hidden).toBe(true);
    expect(summary.closest('[hidden]')).toBeNull();
    expect(where(d.activeElement)).toBe(where(summary));
    expect(summary.getAttribute('tabindex')).toBe('-1');
  });

  it('moves focus to the visible status when the checkout saved but the refresh failed', async () => {
    const { d, controller } = setup({ today: [{ data: ready({ checkin: CHECKIN_ROW }) }, new Error('offline')] });
    await controller.load();
    await completeCheckout(d);
    const statusEl = d.getElementById('sessionPilotStatus');
    expect(statusEl.textContent).toBe('마무리 체크는 저장됐어요. 화면을 새로 고치지 못했으니 잠시 뒤 다시 열어 주세요.');
    expect(statusEl.closest('[hidden]')).toBeNull();
    expect(where(d.activeElement)).toBe(where(statusEl));
  });
});

describe('tablet wiring and layout markers', () => {
  const main = readFileSync(resolve(root, 'src/tablet/main.js'), 'utf8');
  const css = readFileSync(resolve(root, 'src/tablet/tablet.css'), 'utf8');

  it('reads and writes only through the pilot RPCs, keeping phone + PIN login and the existing plan/MathFlat flow', () => {
    expect(main).toContain("import { createSessionPilotController } from './session-pilot-view.js'");
    expect(main).toContain("rpc('student_session_pilot_today')");
    expect(main).toContain("rpc('student_submit_session_checkin', args)");
    expect(main).toContain("rpc('student_submit_session_checkout', args)");
    expect(main).toContain("rpc('student_today_learning_plan')");
    expect(main).not.toMatch(/from\('session_(checkins|checkouts|interventions)'\)/);
    expect(main).not.toContain('kiosk_attendance');
    expect(html).toContain('id=loginForm');
    expect(html).toContain('id=quickActionMathflat');
    // Check-in sits above the existing plan, and "continue" lands on the plan heading.
    expect(html.indexOf('id=sessionPilot ')).toBeLessThan(html.indexOf('id=todayPlan '));
    expect(html).toContain('<h2 id=todayPlanTitle tabindex=-1>');
    expect(main).toMatch(/onContinue: \(\) => \{[^}]*loadLearningPlan\(\)[^}]*todayPlanTitle[^}]*focus/s);
  });

  it('loads the pilot with the student and clears it synchronously on logout before any await', () => {
    expect(main).toMatch(/loadLearningPlan\(\);\s*\n\s*sessionPilot\.load\(\);/);
    const logout = main.slice(main.indexOf("byId('logout').addEventListener"));
    expect(logout.indexOf('sessionPilot.reset()')).toBeGreaterThan(-1);
    expect(logout.indexOf('sessionPilot.reset()')).toBeLessThan(logout.indexOf('await signOut()'));
  });

  it('uses a deterministic self-hosted Korean font for the pilot UI', () => {
    expect(css).toMatch(/@font-face\s*\{[^}]*font-family:\s*'IBM Plex Sans KR'[^}]*url\('\/portal\/fonts\/ibm-plex-sans-kr-400\.woff2'\)/);
    expect(css).not.toMatch(/fonts\.googleapis|fonts\.gstatic|cdn\./);
    expect(css).toContain("font-family:'IBM Plex Sans KR'");
  });

  it('keeps 44px+ touch targets, visible keyboard focus and no horizontal overflow at 375px', () => {
    expect(css).toMatch(/\.session-pilot-chip\s*\{[^}]*min-height:\s*48px/);
    expect(css).toMatch(/\.session-pilot-submit\s*\{[^}]*min-height:\s*48px/);
    expect(css).toMatch(/\.session-pilot-open\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.session-pilot-chip input:focus-visible\s*\+\s*span\s*\{[^}]*outline:/);
    expect(css).toMatch(/\.session-pilot-chip input\s*\{[^}]*opacity:\s*0/);
    expect(css).toMatch(/\.session-pilot-options\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(/\.session-pilot\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/@media \(max-width:\s*400px\)\s*\{[^@]*\.session-pilot-chip\s*\{[^}]*flex:\s*1 1 100%/);
    expect(css).toMatch(/\.session-pilot-input\s*\{[^}]*max-width:\s*100%/);
  });
});
