import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindAdminHome, computeHomeFromSnapshot, HOME_METRIC_KEYS } from '../src/portal/admin-home.js';
import { ADMIN_HOME_SNAPSHOT_METRIC_KEYS, AdminHomeSnapshotContractError, parseAdminHomeSnapshot } from '../src/portal/admin-home-snapshot.js';

// Admin Home prefers the canonical admin_home_snapshot_v1 RPC; the multi-request client-derived
// loaders remain only as the staged-rollout fallback for an old database without the RPC.
const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const homeStart = html.indexOf('<section id=adminDashboard');
const homeHtml = html.slice(homeStart, html.indexOf('<!-- /adminDashboard -->', homeStart));
const NOW = new Date('2026-12-08T08:00:00Z');

function payload(counts = {}) {
  const all = {
    students_active: [12, 1, null], students_paused: [2, 0, null], students_returning: [1, 0, null], students_withdrawn: [3, 1, null],
    sessions_today: [9, 1, null],
    attendance_missing_today: [3, 1, null], attendance_missing_older: [2, 1, null], attendance_missing: [5, 2, null],
    checkout_needed_today: [2, 0, null], checkout_needed_older: [1, 0, null], checkout_needed: [3, 0, null],
    assignments_principal_check: [4, 0, 0], assignments_submitted: [3, 1, 0], assignments_needs_revision: [1, 0, 0], assignments_overdue: [2, 0, 1],
    questions_open: [6, 1, 1], students_needing_action: [2, 1, 1],
    ...counts,
  };
  return {
    version: 'admin_home_snapshot.v1', generated_at: '2026-12-08T08:00:00.000000Z', as_of_day: '2026-12-08',
    metrics: ADMIN_HOME_SNAPSHOT_METRIC_KEYS.map((key) => ({ key, count: all[key][0], excluded_test: all[key][1], unlinked: all[key][2] })),
    needs_action_students: all.students_needing_action[0] === 0 ? [] : [
      { profile_id: '11111111-1111-4111-8111-111111111111', student_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      { profile_id: '22222222-2222-4222-8222-222222222222', student_id: null },
    ],
  };
}
const canonical = (counts) => parseAdminHomeSnapshot(payload(counts));
const byKey = (actions) => Object.fromEntries(actions.map((action) => [action.key, action]));
const missingRpc = () => Object.assign(new Error('Could not find the function public.admin_home_snapshot_v1 without parameters in the schema cache'), { code: 'PGRST202' });

describe('computeHomeFromSnapshot — canonical facts drive the unchanged Home model', () => {
  it('maps every KPI, action and student status from the snapshot', () => {
    const { metrics, actions, students } = computeHomeFromSnapshot({ status: 'ready', data: canonical() });
    expect(Object.keys(metrics)).toEqual(HOME_METRIC_KEYS);
    expect(metrics.enrolled).toEqual({ status: 'ready', value: 12, detail: '가상 테스트 2명 제외' });
    expect(metrics.sessionsToday).toEqual({ status: 'ready', value: 9, detail: '취소된 수업 제외' });
    expect(metrics.missing).toEqual({ status: 'ready', value: 5, detail: '지난 미처리 포함' });
    expect(metrics.checkout).toEqual({ status: 'ready', value: 3, detail: '지난 미처리 포함' });
    expect(metrics.submitted).toEqual({ status: 'ready', value: 3, detail: '오래된 제출부터 검토' });
    expect(metrics.revisionOverdue).toEqual({ status: 'ready', value: 3, detail: '수정 대기 1 · 미제출 지연 2' });
    expect(metrics.questions).toEqual({ status: 'ready', value: 6, detail: '답변 대기' });
    expect(metrics.studentsNeedingAction).toEqual({ status: 'ready', value: 2, detail: '과제·질문 기준' });
    const a = byKey(actions);
    expect(a.missing).toMatchObject({ status: 'todo', count: 5, view: 'today-attendance', target: '' });
    expect(a.checkout).toMatchObject({ status: 'todo', count: 3, view: 'today-attendance' });
    expect(a.principalCheck).toMatchObject({ status: 'todo', count: 4, view: 'manage', target: 'action', filter: 'principal_check' });
    expect(a.submitted).toMatchObject({ status: 'todo', count: 3, view: 'review' });
    expect(a.revision).toMatchObject({ status: 'todo', count: 1, filter: 'needs_revision' });
    expect(a.overdue).toMatchObject({ status: 'todo', count: 2, filter: 'overdue' });
    expect(a.questions).toMatchObject({ status: 'todo', count: 6, view: 'questions' });
    expect(a.students).toMatchObject({ status: 'todo', count: 2, view: 'manage', target: 'students' });
    expect(actions.map((action) => action.key)).toEqual(['missing', 'checkout', 'principalCheck', 'submitted', 'revision', 'overdue', 'questions', 'students']);
    expect(students).toEqual({ status: 'ready', counts: { active: 12, paused: 2, returning: 1, withdrawn: 3 }, excludedTest: 2 });
  });

  it('shows a real zero as ready/done and the registry note without test rows', () => {
    const zero = Object.fromEntries(ADMIN_HOME_SNAPSHOT_METRIC_KEYS.map((key) => [key, [0, 0, ['assignments_principal_check', 'assignments_submitted', 'assignments_needs_revision', 'assignments_overdue', 'questions_open', 'students_needing_action'].includes(key) ? 0 : null]]));
    const { metrics, actions, students } = computeHomeFromSnapshot({ status: 'ready', data: canonical(zero) });
    for (const key of HOME_METRIC_KEYS) expect(metrics[key], key).toMatchObject({ status: 'ready', value: 0 });
    expect(metrics.enrolled.detail).toBe('학생 운영대장 기준');
    expect(actions.every((action) => action.status === 'done' && action.count === 0)).toBe(true);
    expect(students).toEqual({ status: 'ready', counts: { active: 0, paused: 0, returning: 0, withdrawn: 0 }, excludedTest: 0 });
  });

  it('never turns loading, error or an invalid snapshot into numbers or 완료', () => {
    for (const status of ['loading', 'error', 'invalid']) {
      const { metrics, actions, students } = computeHomeFromSnapshot({ status });
      for (const key of HOME_METRIC_KEYS) expect(metrics[key], `${status} ${key}`).toMatchObject({ status, value: null });
      expect(actions.every((action) => action.status === status && action.count === null), status).toBe(true);
      expect(students).toEqual({ status, counts: null, excludedTest: 0 });
    }
    expect(computeHomeFromSnapshot({ status: 'invalid' }).metrics.missing.detail).toBe('확인 불가');
    expect(computeHomeFromSnapshot({ status: 'error' }).metrics.missing.detail).toBe('불러오지 못했습니다');
  });

  it('never renders a rounded sum: an unsafe 수정 대기 + 미제출 지연 or test-student sum makes the whole Home 확인 불가', () => {
    // Bypasses the parser on purpose: the renderer must not trust its input to keep sums safe.
    const base = canonical();
    const forge = (patch) => ({ ...base, metrics: { ...base.metrics, ...patch } });
    for (const data of [
      forge({ assignments_needs_revision: { count: Number.MAX_SAFE_INTEGER, excludedTest: 0, unlinked: 0 } }),
      forge({ students_paused: { count: 2, excludedTest: Number.MAX_SAFE_INTEGER, unlinked: null } }),
    ]) {
      const { metrics, actions, students } = computeHomeFromSnapshot({ status: 'ready', data });
      for (const key of HOME_METRIC_KEYS) expect(metrics[key], key).toMatchObject({ status: 'invalid', value: null });
      expect(actions.every((action) => action.status === 'invalid' && action.count === null)).toBe(true);
      expect(students).toEqual({ status: 'invalid', counts: null, excludedTest: 0 });
    }
  });
});

// ── DOM ─────────────────────────────────────────────────────────────────────────────────────────
function deferred() {
  let resolveFn; let rejectFn;
  const promise = new Promise((res, rej) => { resolveFn = res; rejectFn = rej; });
  return { promise, resolve: resolveFn, reject: rejectFn };
}
const legacySnapshot = () => ({
  sessions: [{ attendance_id: 'a1', status: 'scheduled', session_status: 'scheduled', open_followups: ['missing'], starts_at: '2026-12-08T06:00:00Z', ends_at: '2026-12-08T08:00:00Z' }],
  unresolved_sessions: [], failed_messages: [], draft_messages: [], makeup_drafts: [], queues: {},
});
const legacySummary = () => ({ counts: { principal_check: 0, submitted: 7, needs_revision: 0, overdue: 0 }, actionItems: [], studentItems: [] });
function setup({ canonicalLoader, isCurrent = () => true } = {}) {
  const dom = new JSDOM(`<main>${homeHtml}</main>`, { pretendToBeVisual: true });
  const { document } = dom.window;
  const loaders = {
    canonical: vi.fn(canonicalLoader),
    snapshot: vi.fn(async () => legacySnapshot()), summary: vi.fn(async () => legacySummary()), questions: vi.fn(async () => 11),
    registry: vi.fn(async () => ({ mode: 'persistent', students: [{ id: 's1', status: 'active' }] })),
  };
  const home = bindAdminHome(document, { loaders, isCurrent, now: () => NOW });
  return { document, loaders, home };
}
const card = (document, key) => document.querySelector(`[data-home-metric="${key}"]`);
const value = (document, key) => card(document, key).querySelector('.home-kpi-value').textContent;
const legacyCalls = (loaders) => ['snapshot', 'summary', 'questions', 'registry'].map((key) => loaders[key].mock.calls.length);
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0)); };

describe('bindAdminHome — canonical snapshot first', () => {
  it('renders only from the canonical snapshot and never calls the legacy loaders', async () => {
    const ctx = setup({ canonicalLoader: async () => canonical() });
    expect(await ctx.home.refresh()).toBe(true);
    expect(ctx.loaders.canonical).toHaveBeenCalledTimes(1);
    expect(legacyCalls(ctx.loaders)).toEqual([0, 0, 0, 0]);
    expect(value(ctx.document, 'missing')).toBe('5');
    expect(value(ctx.document, 'enrolled')).toBe('12');
    expect(value(ctx.document, 'questions')).toBe('6');
    expect(card(ctx.document, 'revisionOverdue').textContent).toContain('수정 대기 1 · 미제출 지연 2');
    expect(ctx.document.getElementById('adminHomeStudentCounts').textContent).toContain('퇴원3명');
    expect(ctx.document.getElementById('adminHomeStudentsNote').textContent).toContain('가상 테스트 학생 2명은 제외');
    expect(ctx.document.querySelector('[data-home-action="principalCheck"] button').textContent).toContain('4건');
    expect(ctx.document.getElementById('adminHomeStatus').textContent).toBe('');
  });

  it('shows loading in every card until the canonical snapshot settles', async () => {
    const pending = deferred();
    const ctx = setup({ canonicalLoader: () => pending.promise });
    const refreshing = ctx.home.refresh();
    expect(card(ctx.document, 'enrolled').dataset.state).toBe('loading');
    expect(value(ctx.document, 'missing')).toBe('…');
    expect(ctx.document.getElementById('adminHomeStatus').textContent).toContain('불러오는 중');
    pending.resolve(canonical());
    await refreshing;
    expect(value(ctx.document, 'missing')).toBe('5');
  });

  it('falls back to the legacy loaders only for the exact missing-RPC error', async () => {
    const ctx = setup({ canonicalLoader: async () => { throw missingRpc(); } });
    expect(await ctx.home.refresh()).toBe(true);
    expect(legacyCalls(ctx.loaders)).toEqual([1, 1, 1, 1]);
    expect(value(ctx.document, 'submitted')).toBe('7');
    expect(value(ctx.document, 'questions')).toBe('11');
    expect(value(ctx.document, 'enrolled')).toBe('1');
    // The next refresh tries the canonical RPC again (the migration may have been applied meanwhile).
    ctx.loaders.canonical.mockImplementation(async () => canonical());
    await ctx.home.refresh();
    expect(ctx.loaders.canonical).toHaveBeenCalledTimes(2);
    expect(legacyCalls(ctx.loaders)).toEqual([1, 1, 1, 1]);
    expect(value(ctx.document, 'questions')).toBe('6');
  });

  it('keeps permission, network, look-alike and general errors visible instead of falling back', async () => {
    const errors = [
      Object.assign(new Error('admin required'), { code: '42501' }),
      new TypeError('Failed to fetch'),
      Object.assign(new Error('Could not find the function public.admin_home_snapshot_v10 without parameters'), { code: 'PGRST202' }),
      Object.assign(new Error('function public.is_admin() does not exist'), { code: '42883' }),
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
    ];
    for (const error of errors) {
      const ctx = setup({ canonicalLoader: async () => { throw error; } });
      expect(await ctx.home.refresh(), error.message).toBe(true);
      expect(legacyCalls(ctx.loaders), error.message).toEqual([0, 0, 0, 0]);
      for (const key of HOME_METRIC_KEYS) {
        expect(card(ctx.document, key).dataset.state, `${error.message} ${key}`).toBe('error');
        expect(value(ctx.document, key)).toBe('—');
      }
      for (const row of ctx.document.querySelectorAll('[data-home-action]')) {
        expect(row.textContent, error.message).not.toContain('완료');
        expect(row.querySelector('button')).toBeNull();
      }
      expect(ctx.document.getElementById('adminHomeStudentCounts').children).toHaveLength(0);
      expect(ctx.document.getElementById('adminHomeStatus').textContent).toContain('불러오지 못했습니다');
    }
  });

  it('shows a malformed or mixed-version snapshot as 확인 불가, never as zero or 완료', async () => {
    const ctx = setup({ canonicalLoader: async () => { throw new AdminHomeSnapshotContractError('version'); } });
    await ctx.home.refresh();
    expect(legacyCalls(ctx.loaders)).toEqual([0, 0, 0, 0]);
    for (const key of HOME_METRIC_KEYS) {
      expect(card(ctx.document, key).dataset.state, key).toBe('invalid');
      expect(card(ctx.document, key).textContent, key).toContain('확인 불가');
    }
    for (const row of ctx.document.querySelectorAll('[data-home-action]')) {
      expect(row.textContent).toContain('확인 불가');
      expect(row.textContent).not.toContain('완료');
    }
    expect(ctx.document.getElementById('adminHomeStudentsNote').textContent).toContain('확인할 수 없');
    expect(ctx.document.getElementById('adminHomeStatus').textContent).toContain('확인할 수 없');
  });
});

describe('bindAdminHome — latest-navigation guards for the canonical snapshot', () => {
  it('ignores an older canonical response that settles after a newer refresh', async () => {
    const calls = [];
    const ctx = setup({ canonicalLoader: () => { const d = deferred(); calls.push(d); return d.promise; } });
    const first = ctx.home.refresh();
    const second = ctx.home.refresh();
    calls[1].resolve(canonical());
    expect(await second).toBe(true);
    calls[0].resolve(canonical({ questions_open: [99, 0, 0] }));
    expect(await first).toBe(false);
    await flush();
    expect(value(ctx.document, 'questions')).toBe('6');
  });

  it('does not publish, or start the fallback, after the operator navigated away', async () => {
    let current = true;
    const pending = deferred();
    const ctx = setup({ canonicalLoader: () => pending.promise, isCurrent: () => current });
    const refreshing = ctx.home.refresh();
    current = false;
    pending.resolve(canonical());
    expect(await refreshing).toBe(false);
    expect(value(ctx.document, 'missing')).toBe('…');

    current = true;
    const missing = deferred();
    ctx.loaders.canonical.mockImplementation(() => missing.promise);
    const again = ctx.home.refresh();
    current = false;
    missing.reject(missingRpc());
    expect(await again).toBe(false);
    await flush();
    expect(legacyCalls(ctx.loaders)).toEqual([0, 0, 0, 0]);
  });

  it('drops a stale canonical failure after leaving and returning', async () => {
    const calls = [];
    const ctx = setup({ canonicalLoader: () => { const d = deferred(); calls.push(d); return d.promise; } });
    const first = ctx.home.refresh();
    const second = ctx.home.refresh(); // leave + return starts a new generation
    calls[1].resolve(canonical());
    await second;
    calls[0].reject(Object.assign(new Error('admin required'), { code: '42501' }));
    await first; await flush();
    expect(card(ctx.document, 'missing').dataset.state).toBe('ready');
    expect(ctx.document.getElementById('adminHomeStatus').textContent).toBe('');
  });

  it('a destroyed home publishes nothing', async () => {
    const pending = deferred();
    const ctx = setup({ canonicalLoader: () => pending.promise });
    const refreshing = ctx.home.refresh();
    ctx.home.destroy();
    pending.resolve(canonical());
    expect(await refreshing).toBe(false);
    expect(value(ctx.document, 'missing')).toBe('…');
  });
});
