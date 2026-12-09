import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindSessionPilotAdmin } from '../src/portal/session-pilot-admin.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const start = html.indexOf('<section id=sessionPilotSection');
const sectionHtml = html.slice(start, html.indexOf('\n    </section>', start) + '\n    </section>'.length);
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const where = (el) => (el ? [el.tagName, el.id, el.className, el.closest?.('li')?.dataset.studentName ?? ''].join('|') : 'null');
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

const item = (patch) => ({
  checkin_id: 'c-' + patch.student_name, student_id: 's-' + patch.student_name, grade: '중2', homework_status: 'complete', first_focus: 'new_progress',
  caution: 'redo', plan_response: 'confirm', plan_revision: 2, problem_refs: null, checked_in_at: '2099-11-18T07:10:00Z',
  first_task: '숙제 p.30', state: 'waiting', priority: 'can_start', priority_rank: 4, intervention: null, checkout: null, ...patch,
});
const QUEUE = { enabled: true, lesson_date: '2099-11-18', items: [
  item({ student_name: '바로시작' }),
  item({ student_name: '막힘', first_focus: 'stuck_problem', priority: 'stuck_problem', priority_rank: 2, problem_refs: '7', homework_status: 'partial' }),
  item({ student_name: '개념', first_focus: 'concept', priority: 'urgent', priority_rank: 1, plan_response: 'request_change' }),
] };
const METRICS = { enabled: true, checkins: 3, eligible_attendance: 4, missing_checkin_rate: 0.25, change_request_rate: 0.333, client_reported_checkin_seconds: { median: 40 }, first_intervention_minutes: { median: 5 }, checkout_completion_rate: 0.5 };

function setup(handlers = {}) {
  const d = new JSDOM(`<main>${sectionHtml}</main>`).window.document;
  const calls = [];
  const defaults = {
    admin_session_pilot_setting: () => ({ data: { enabled: true, revision: 2 } }),
    admin_session_pilot_queue: () => ({ data: QUEUE }),
    admin_session_pilot_metrics: () => ({ data: METRICS }),
    admin_set_session_pilot_enabled: () => ({ data: { enabled: false, revision: 3 } }),
    admin_record_session_intervention: () => ({ data: { result: 'recorded' } }),
  };
  const all = { ...defaults, ...handlers };
  const client = { rpc: vi.fn(async (fn, args) => {
    calls.push([fn, args]);
    const h = all[fn];
    const next = Array.isArray(h) ? (h.length > 1 ? h.shift() : h[0]) : h;
    const r = typeof next === 'function' ? await next(args) : next;
    if (r instanceof Error) throw r;
    return r;
  }) };
  const current = { value: true };
  let n = 0;
  const pilot = bindSessionPilotAdmin(d, { client, isCurrent: () => current.value, newRequestId: () => `rid-${++n}`, now: () => new Date('2099-11-18T08:00:00Z') });
  return { d, client, calls, pilot, current };
}
const names = (d) => [...d.querySelectorAll('#sessionPilotQueue > li')].map((li) => li.dataset.studentName);

describe('admin session pilot queue', () => {
  it('shows waiting students in priority order with homework, first task and recommended action; details collapsed', async () => {
    const { d, pilot, calls } = setup();
    await pilot.refresh();
    expect(names(d)).toEqual(['개념', '막힘', '바로시작']);
    const first = d.querySelector('#sessionPilotQueue > li');
    expect(first.querySelector('.session-pilot-priority').textContent).toBe('먼저 개입');
    expect(first.querySelector('.session-pilot-current').textContent).toBe('숙제 다 했어요 · 첫 할 일: 숙제 p.30');
    expect(first.querySelector('.session-pilot-action').textContent).toBe('권장: 계획 변경 요청 · 개념 질문 — 시작 전에 개념을 짧게 설명해 주세요. · 주의: 재풀이');
    const details = first.querySelector('details');
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('계획 응답: 바꾸고 싶어요 (rev 2)');
    expect(d.getElementById('sessionPilotEnabled').checked).toBe(true);
    expect(calls.find(([fn]) => fn === 'admin_session_pilot_metrics')[1]).toEqual({ p_from: '2099-11-05', p_to: '2099-11-18' });
    expect([...d.querySelectorAll('#sessionPilotMetrics dt')].map((dt) => dt.textContent)).toContain('체크인 누락률');
    // Remote text is rendered as text, never markup.
    const evil = setup({ admin_session_pilot_queue: () => ({ data: { ...QUEUE, items: [item({ student_name: '<img src=x onerror=alert(1)>' })] } }) });
    await evil.pilot.refresh();
    expect(evil.d.querySelector('#sessionPilotQueue img')).toBeNull();
  });

  it('applies only the latest refresh', async () => {
    const slow = deferred();
    const { d, pilot } = setup({ admin_session_pilot_queue: [() => slow.promise, () => ({ data: { ...QUEUE, items: [QUEUE.items[0]] } })] });
    const first = pilot.refresh();
    await pilot.refresh();
    slow.resolve({ data: QUEUE });
    await first;
    expect(names(d)).toEqual(['바로시작']);
  });

  it('shows a rollout notice when the backend is not deployed', async () => {
    const { d, pilot } = setup({ admin_session_pilot_setting: () => ({ error: { code: 'PGRST202', message: 'Could not find the function public.admin_session_pilot_setting without parameters' } }) });
    await pilot.refresh();
    expect(d.getElementById('sessionPilotAdminNotice').hidden).toBe(false);
    expect(d.getElementById('sessionPilotEnabled').disabled).toBe(true);
  });

  it('toggles with the revision captured before the await and reverts on conflict', async () => {
    const { d, pilot, calls } = setup({ admin_set_session_pilot_enabled: () => ({ error: { code: '40001', message: 'session pilot setting changed' } }) });
    await pilot.refresh();
    const toggle = d.getElementById('sessionPilotEnabled');
    toggle.checked = false;
    toggle.dispatchEvent(new d.defaultView.Event('change'));
    await flush();
    expect(calls.find(([fn]) => fn === 'admin_set_session_pilot_enabled')[1]).toEqual({ p_enabled: false, p_expected_revision: 2 });
    expect(toggle.checked).toBe(true);
    expect(d.getElementById('sessionPilotAdminResult').textContent).toBe('다른 사용자가 먼저 변경했습니다. 최신 상태를 확인해 주세요.');
  });
});

describe('admin intervention recording', () => {
  const open = async (ctx, name) => {
    await ctx.pilot.refresh();
    [...ctx.d.querySelectorAll('#sessionPilotQueue > li')].find((li) => li.dataset.studentName === name).querySelector('.session-pilot-record').click();
  };
  const fill = (d) => {
    d.getElementById('sessionPilotActualProgress').value = ' p.31까지 ';
    d.querySelector('input[name=sessionPilotBlocked][value=condition]').checked = true;
    d.getElementById('sessionPilotBlockedNote').value = '조건 표시 누락';
    d.getElementById('sessionPilotNextFirstAction').value = '7번 조건 표시부터';
    d.getElementById('sessionPilotConfirmedHomework').value = 'p.32 1~5번';
  };
  const submit = (d) => d.getElementById('sessionPilotInterventionForm').dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));

  it('hides unreliable teacher redo confirmation and records not_checked internally for schema compatibility', async () => {
    const ctx = setup();
    await open(ctx, '막힘');
    const { d, calls } = ctx;
    expect(d.getElementById('sessionPilotInterventionForm').hidden).toBe(false);
    expect(d.getElementById('sessionPilotInterventionTitle').textContent).toBe('막힘 · 개입 기록');
    expect(d.activeElement).toBe(d.getElementById('sessionPilotInterventionTitle'));
    expect(d.querySelectorAll('input[name=sessionPilotRedo]')).toHaveLength(0);
    expect(d.getElementById('sessionPilotInterventionForm').textContent).not.toContain('재풀이 결과');
    fill(d);
    submit(d);
    submit(d); // double submit while in flight
    await flush();
    const writes = calls.filter(([fn]) => fn === 'admin_record_session_intervention');
    expect(writes).toHaveLength(1);
    expect(writes[0][1]).toEqual({
      p_request_id: 'rid-1', p_checkin_id: 'c-막힘', p_actual_progress: 'p.31까지', p_blocked_type: 'condition', p_blocked_note: '조건 표시 누락',
      p_redo_result: 'not_checked', p_next_first_action: '7번 조건 표시부터', p_confirmed_homework: 'p.32 1~5번',
    });
    expect(d.getElementById('sessionPilotInterventionForm').hidden).toBe(true);
    expect(d.getElementById('sessionPilotAdminResult').textContent).toBe('개입 기록을 저장했습니다.');
    // The pilot never calls learning-plan confirmation or next-progress approval.
    expect(calls.map(([fn]) => fn).filter((fn) => /confirm_learning_item|approve_new_progress|publish_learning_plan/.test(fn))).toEqual([]);
  });

  it('keeps the same request id for a retry after a failed write', async () => {
    const ctx = setup({ admin_record_session_intervention: [() => new Error('Failed to fetch'), () => ({ data: { result: 'already_recorded' } })] });
    await open(ctx, '막힘');
    fill(ctx.d);
    submit(ctx.d);
    await flush();
    expect(ctx.d.getElementById('sessionPilotAdminResult').textContent).toBe('Failed to fetch');
    expect(ctx.d.getElementById('sessionPilotInterventionForm').hidden).toBe(false);
    submit(ctx.d);
    await flush();
    expect(ctx.calls.filter(([fn]) => fn === 'admin_record_session_intervention').map(([, a]) => a.p_request_id)).toEqual(['rid-1', 'rid-1']);
  });

  it('reports a committed write truthfully when the refresh fails', async () => {
    const ctx = setup({ admin_session_pilot_queue: [() => ({ data: QUEUE }), () => new Error('offline')] });
    await open(ctx, '막힘');
    fill(ctx.d);
    submit(ctx.d);
    await flush();
    expect(ctx.d.getElementById('sessionPilotAdminResult').textContent).toBe('처리는 완료됐지만 화면 새로고침에 실패했습니다.');
    expect(ctx.d.getElementById('sessionPilotInterventionForm').hidden).toBe(true);
  });

  it('does not report a failure when a newer manual refresh supersedes the post-save refresh', async () => {
    const slow = deferred();
    const ctx = setup({ admin_session_pilot_queue: [() => ({ data: QUEUE }), () => slow.promise, () => ({ data: QUEUE })] });
    await open(ctx, '막힘');
    fill(ctx.d);
    submit(ctx.d);
    await flush(); // write committed, post-save refresh is waiting on the slow queue load
    ctx.d.getElementById('sessionPilotRefresh').click(); // newer manual refresh wins
    await flush();
    slow.resolve({ data: { ...QUEUE, items: [] } });
    await flush();
    expect(ctx.d.getElementById('sessionPilotAdminResult').textContent).toBe('개입 기록을 저장했습니다.');
    expect(ctx.d.getElementById('sessionPilotAdminError').textContent).toBe('');
    expect(names(ctx.d)).toEqual(['개념', '막힘', '바로시작']); // the stale (empty) snapshot was not applied
  });

  it('suppresses a stale post-save refresh failure after a newer refresh already succeeded', async () => {
    const slow = deferred();
    const ctx = setup({ admin_session_pilot_queue: [() => ({ data: QUEUE }), () => slow.promise, () => ({ data: QUEUE })] });
    await open(ctx, '막힘');
    fill(ctx.d);
    submit(ctx.d);
    await flush();
    ctx.d.getElementById('sessionPilotRefresh').click();
    await flush();
    slow.resolve(new Error('stale network error'));
    await flush();
    expect(ctx.d.getElementById('sessionPilotAdminResult').textContent).toBe('개입 기록을 저장했습니다.');
    expect(ctx.d.getElementById('sessionPilotAdminError').textContent).toBe('');
  });

  it('suppresses a stale toggle refresh failure after a newer manual refresh succeeded', async () => {
    const slow = deferred();
    const ctx = setup({ admin_session_pilot_queue: [() => ({ data: QUEUE }), () => slow.promise, () => ({ data: QUEUE })] });
    await ctx.pilot.refresh();
    const toggle = ctx.d.getElementById('sessionPilotEnabled');
    toggle.checked = false;
    toggle.dispatchEvent(new ctx.d.defaultView.Event('change'));
    await flush();
    ctx.d.getElementById('sessionPilotRefresh').click();
    await flush();
    slow.resolve(new Error('stale network error'));
    await flush();
    expect(ctx.d.getElementById('sessionPilotAdminResult').textContent).toBe('수업 체크 시범 운영을 껐습니다.');
  });

  const recordButton = (d, name) => [...d.querySelectorAll('#sessionPilotQueue > li')].find((li) => li.dataset.studentName === name)?.querySelector('.session-pilot-record');

  it('returns focus to the originating 개입 기록 button after cancel', async () => {
    const ctx = setup();
    await open(ctx, '막힘');
    expect(where(ctx.d.activeElement)).toBe(where(ctx.d.getElementById('sessionPilotInterventionTitle')));
    ctx.d.getElementById('sessionPilotInterventionCancel').focus();
    ctx.d.getElementById('sessionPilotInterventionCancel').click();
    expect(ctx.d.getElementById('sessionPilotInterventionForm').hidden).toBe(true);
    expect(where(ctx.d.activeElement)).toBe(where(recordButton(ctx.d, '막힘')));
  });

  it('returns focus to the re-rendered 개입 기록 button for the same student after save', async () => {
    const ctx = setup();
    await open(ctx, '막힘');
    fill(ctx.d);
    ctx.d.getElementById('sessionPilotInterventionSubmit').focus();
    submit(ctx.d);
    await flush();
    expect(ctx.d.getElementById('sessionPilotAdminResult').textContent).toBe('개입 기록을 저장했습니다.');
    const button = recordButton(ctx.d, '막힘');
    expect(button.isConnected).toBe(true);
    expect(where(ctx.d.activeElement)).toBe(where(button));
    expect(ctx.d.activeElement === button).toBe(true);
  });

  it('falls back to the visible queue refresh button when the originating student is gone after save', async () => {
    const ctx = setup({ admin_session_pilot_queue: [() => ({ data: QUEUE }), () => ({ data: { ...QUEUE, items: [QUEUE.items[0]] } })] });
    await open(ctx, '막힘');
    fill(ctx.d);
    ctx.d.getElementById('sessionPilotInterventionSubmit').focus();
    submit(ctx.d);
    await flush();
    expect(recordButton(ctx.d, '막힘')).toBeUndefined();
    expect(where(ctx.d.activeElement)).toBe(where(ctx.d.getElementById('sessionPilotRefresh')));
  });

  it('clears the selection when the selected student disappears from a refresh', async () => {
    const ctx = setup({ admin_session_pilot_queue: [() => ({ data: QUEUE }), () => ({ data: { ...QUEUE, items: [QUEUE.items[0]] } })] });
    await open(ctx, '막힘');
    await ctx.pilot.refresh();
    expect(ctx.d.getElementById('sessionPilotInterventionForm').hidden).toBe(true);
    expect(ctx.d.getElementById('sessionPilotAdminResult').textContent).toBe('선택한 학생이 대기열에서 사라져 선택을 해제했습니다.');
  });

  it('does not touch the screen after the admin navigated away mid-write', async () => {
    const late = deferred();
    const ctx = setup({ admin_record_session_intervention: [() => late.promise] });
    await open(ctx, '막힘');
    fill(ctx.d);
    submit(ctx.d);
    ctx.current.value = false;
    late.resolve({ data: { result: 'recorded' } });
    await flush();
    expect(ctx.d.getElementById('sessionPilotAdminResult').textContent).toBe('');
  });
});

describe('admin markers', () => {
  const admin = readFileSync(resolve(root, 'src/portal/admin.js'), 'utf8');
  const css = readFileSync(resolve(root, 'src/portal/portal.css'), 'utf8');
  it('binds the pilot on the 오늘 수업 view and tears it down with the session', () => {
    expect(admin).toContain("import { bindSessionPilotAdmin } from './session-pilot-admin.js'");
    expect(admin).toMatch(/if \(todayClass\) await refreshSessionPilot\(navigation\)/);
    expect(admin).toMatch(/if \(todayAttendance\) await refreshTodayOperations\(navigation, bucket, asOf\)/);
    expect(admin).toContain('sessionPilotAdmin?.destroy()');
    expect(html.indexOf('id=sessionPilotSection')).toBeGreaterThan(html.indexOf('id=todayOpsSection'));
  });
  it('keeps 44px targets and no overflow at 375px', () => {
    expect(css).toMatch(/\.session-pilot-admin\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.session-pilot-record\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.session-pilot-toggle\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.session-pilot-admin-choices label\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/@media \(max-width:\s*400px\)\s*\{[^@]*\.session-pilot-admin/);
  });
});
