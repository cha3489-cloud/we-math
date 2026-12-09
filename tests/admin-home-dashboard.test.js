import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindAdminHome, computeHomeMetrics, HOME_METRIC_KEYS } from '../src/portal/admin-home.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const homeStart = html.indexOf('<section id=adminDashboard');
const homeHtml = html.slice(homeStart, html.indexOf('<!-- /adminDashboard -->', homeStart));
const adminJs = readFileSync(resolve(root, 'src/portal/admin.js'), 'utf8');
const homeJs = readFileSync(resolve(root, 'src/portal/admin-home.js'), 'utf8');
const css = readFileSync(resolve(root, 'src/portal/portal.css'), 'utf8');

const NOW = new Date('2026-12-08T08:00:00Z');
const snapshot = () => ({
  sessions: [
    { attendance_id: 'a1', status: 'scheduled', session_status: 'scheduled', open_followups: ['missing'], starts_at: '2026-12-08T06:00:00Z', ends_at: '2026-12-08T08:00:00Z' },
    { attendance_id: 'a2', status: 'present', session_status: 'scheduled', open_followups: ['checkout_needed'], checked_in_at: '2026-12-08T06:00:00Z', plan_status: 'published', starts_at: '2026-12-08T06:00:00Z', ends_at: '2026-12-08T07:00:00Z' },
    { attendance_id: 'a3', status: 'scheduled', session_status: 'cancelled', starts_at: '2026-12-08T09:00:00Z', ends_at: '2026-12-08T11:00:00Z' },
  ],
  unresolved_sessions: [], failed_messages: [], draft_messages: [], makeup_drafts: [], queues: {},
});
// Mirrors the summarizeStudentOperations row shape (name, total, counts with every known key).
function studentItem(name, counts, profileId = 'p-' + name) {
  const total = Object.values(counts).reduce((sum, value) => (Number.isInteger(value) ? sum + value : sum), 0);
  return { profileId, name, total, label: '', status: '', priority: 0, counts, nextAction: '', items: [], visibleItems: [], hiddenItemCount: 0 };
}
const summary = () => ({
  counts: { principal_check: 1, submitted: 2, needs_revision: 3, overdue: 1 },
  actionItems: [{}, {}, {}, {}, {}],
  studentItems: [
    studentItem('테스트 A', { principal_check: 1, submitted: 0, needs_revision: 3, overdue: 1, questions: 2 }),
    studentItem('테스트 B', { principal_check: 0, submitted: 2, needs_revision: 0, overdue: 0, questions: 2 }),
  ],
});
const registry = () => ({
  mode: 'persistent',
  students: [
    { id: 's1', status: 'active', isTestData: false }, { id: 's2', status: 'active', isTestData: true },
    { id: 's3', status: 'paused', isTestData: false }, { id: 's4', status: 'withdrawn', isTestData: false },
  ],
});
const ready = (data) => ({ status: 'ready', data });

describe('전체 지표 — computed only from real loaded data', () => {
  it('computes every KPI from the snapshot, summary, exact question count and canonical registry', () => {
    const { metrics } = computeHomeMetrics({ snapshot: ready(snapshot()), summary: ready(summary()), questions: ready(4), registry: registry() }, NOW);
    expect(HOME_METRIC_KEYS).toEqual(['enrolled', 'sessionsToday', 'missing', 'checkout', 'submitted', 'revisionOverdue', 'questions', 'studentsNeedingAction']);
    expect(metrics.enrolled).toMatchObject({ status: 'ready', value: 1 });
    expect(metrics.enrolled.detail).toContain('가상 테스트 1명 제외');
    expect(metrics.sessionsToday).toMatchObject({ status: 'ready', value: 2 });
    expect(metrics.missing).toMatchObject({ status: 'ready', value: 1 });
    expect(metrics.checkout).toMatchObject({ status: 'ready', value: 1 });
    expect(metrics.submitted).toMatchObject({ status: 'ready', value: 2 });
    expect(metrics.revisionOverdue).toMatchObject({ status: 'ready', value: 4, detail: '수정 대기 3 · 미제출 지연 1' });
    expect(metrics.questions).toMatchObject({ status: 'ready', value: 4 });
    expect(metrics.studentsNeedingAction).toMatchObject({ status: 'ready', value: 2 });
  });

  it('refuses to show a 재원생 or 학생 현황 number while the registry is only fixture data', () => {
    const result = computeHomeMetrics({ snapshot: ready(snapshot()), summary: ready(summary()), questions: ready(0), registry: { mode: 'fixture', students: [{ status: 'active', isTestData: true }] } }, NOW);
    expect(result.metrics.enrolled).toMatchObject({ status: 'unavailable', value: null });
    expect(result.students.status).toBe('unavailable');
    const real = computeHomeMetrics({ snapshot: ready(snapshot()), summary: ready(summary()), questions: ready(0), registry: registry() }, NOW);
    expect(real.students).toMatchObject({ status: 'ready', counts: { active: 1, paused: 1, returning: 0, withdrawn: 1 }, excludedTest: 1 });
  });

  it('reports loading, DB-missing and error per source without inventing numbers', () => {
    const missing = Object.assign(new Error('Could not find the function public.admin_today_operations'), { code: 'PGRST202' });
    const { metrics, actions } = computeHomeMetrics({
      snapshot: { status: 'error', error: missing }, summary: { status: 'loading' }, questions: { status: 'error', error: new Error('boom') }, registry: registry(),
    }, NOW);
    for (const key of ['sessionsToday', 'missing', 'checkout']) expect(metrics[key]).toMatchObject({ status: 'missing', value: null });
    for (const key of ['submitted', 'revisionOverdue', 'studentsNeedingAction']) expect(metrics[key]).toMatchObject({ status: 'loading', value: null });
    expect(metrics.questions).toMatchObject({ status: 'error', value: null });
    expect(actions.every((action) => action.status !== 'done')).toBe(true);
  });

  it('routes each non-zero action to its standalone screen and marks zero actions done', () => {
    const { actions } = computeHomeMetrics({ snapshot: ready(snapshot()), summary: ready({ ...summary(), counts: { principal_check: 0, submitted: 2, needs_revision: 3, overdue: 0 } }), questions: ready(0), registry: registry() }, NOW);
    const byKey = Object.fromEntries(actions.map((action) => [action.key, action]));
    expect(byKey.missing).toMatchObject({ status: 'todo', count: 1, view: 'today-attendance', target: '' });
    expect(byKey.checkout).toMatchObject({ status: 'todo', count: 1, view: 'today-attendance' });
    expect(byKey.principalCheck).toMatchObject({ status: 'done', count: 0 });
    expect(byKey.submitted).toMatchObject({ status: 'todo', count: 2, view: 'review' });
    expect(byKey.revision).toMatchObject({ status: 'todo', count: 3, view: 'manage', target: 'action', filter: 'needs_revision' });
    expect(byKey.overdue).toMatchObject({ status: 'done' });
    expect(byKey.questions).toMatchObject({ status: 'done', view: 'questions' });
    expect(byKey.students).toMatchObject({ status: 'todo', count: 2, view: 'manage', target: 'students' });
  });
});

describe('Phase C — fail-closed data boundaries', () => {
  const base = () => ({ snapshot: ready(snapshot()), summary: ready(summary()), questions: ready(4), registry: registry() });
  const byKey = (actions) => Object.fromEntries(actions.map((action) => [action.key, action]));
  const INVALID = { status: 'invalid', value: null, detail: '확인 불가' };

  it('treats a snapshot without a well-formed sessions array as unknown, never zero', () => {
    for (const data of [{}, null, { ...snapshot(), sessions: null }, { ...snapshot(), sessions: [null, 3] }, { ...snapshot(), sessions: {} }]) {
      const { metrics, actions } = computeHomeMetrics({ ...base(), snapshot: ready(data) }, NOW);
      for (const key of ['sessionsToday', 'missing', 'checkout']) expect(metrics[key], JSON.stringify(data)).toMatchObject(INVALID);
      expect(byKey(actions).missing).toMatchObject({ status: 'invalid', count: null });
      expect(byKey(actions).checkout).toMatchObject({ status: 'invalid', count: null });
    }
  });

  it('keeps 오늘 수업 known but marks missing/checkout unknown when unresolved sessions are malformed', () => {
    const { metrics } = computeHomeMetrics({ ...base(), snapshot: ready({ ...snapshot(), unresolved_sessions: null }) }, NOW);
    expect(metrics.sessionsToday).toMatchObject({ status: 'ready', value: 2 });
    expect(metrics.missing).toMatchObject(INVALID);
    expect(metrics.checkout).toMatchObject(INVALID);
  });

  it('marks count-based learning KPIs unknown for counts:null, {} and malformed values', () => {
    for (const data of [{}, { ...summary(), counts: null }, { ...summary(), counts: [] }]) {
      const { metrics, actions } = computeHomeMetrics({ ...base(), summary: ready(data) }, NOW);
      expect(metrics.submitted, JSON.stringify(data)).toMatchObject(INVALID);
      expect(metrics.revisionOverdue).toMatchObject(INVALID);
      for (const key of ['principalCheck', 'submitted', 'revision', 'overdue']) {
        expect(byKey(actions)[key], key).toMatchObject({ status: 'invalid', count: null });
      }
    }
    const partial = computeHomeMetrics({ ...base(), summary: ready({ ...summary(), counts: { principal_check: 1, submitted: '2', needs_revision: 3, overdue: -1 } }) }, NOW);
    expect(partial.metrics.submitted).toMatchObject(INVALID);
    expect(partial.metrics.revisionOverdue).toMatchObject(INVALID);
    expect(byKey(partial.actions).principalCheck).toMatchObject({ status: 'todo', count: 1 });
    expect(byKey(partial.actions).revision).toMatchObject({ status: 'todo', count: 3 });
    expect(byKey(partial.actions).overdue).toMatchObject({ status: 'invalid', count: null });
  });

  it('rejects unsafe legacy counts and derived sums instead of rendering rounded numbers', () => {
    const unsafeCount = computeHomeMetrics({ ...base(), questions: ready(Number.MAX_SAFE_INTEGER + 1) }, NOW);
    expect(unsafeCount.metrics.questions).toMatchObject(INVALID);
    expect(byKey(unsafeCount.actions).questions).toMatchObject({ status: 'invalid', count: null });

    const overflow = computeHomeMetrics({
      ...base(),
      summary: ready({
        ...summary(),
        counts: { principal_check: 0, submitted: 0, needs_revision: Number.MAX_SAFE_INTEGER, overdue: 1 },
      }),
    }, NOW);
    expect(overflow.metrics.revisionOverdue).toMatchObject(INVALID);
    expect(byKey(overflow.actions).revision).toMatchObject({ status: 'todo', count: Number.MAX_SAFE_INTEGER });
  });

  it('marks students needing action unknown when studentItems is null or not an array', () => {
    for (const studentItems of [null, undefined, {}, 'x']) {
      const { metrics, actions } = computeHomeMetrics({ ...base(), summary: ready({ ...summary(), studentItems }) }, NOW);
      expect(metrics.studentsNeedingAction, String(studentItems)).toMatchObject(INVALID);
      expect(byKey(actions).students).toMatchObject({ status: 'invalid', count: null });
      expect(metrics.submitted).toMatchObject({ status: 'ready', value: 2 });
    }
  });

  it('marks the open-question KPI unknown for a null or malformed count', () => {
    for (const count of [null, undefined, -1, 1.5, '3']) {
      const { metrics, actions } = computeHomeMetrics({ ...base(), questions: ready(count) }, NOW);
      expect(metrics.questions, String(count)).toMatchObject(INVALID);
      expect(byKey(actions).questions).toMatchObject({ status: 'invalid', count: null });
    }
  });

  it('keeps a legitimate numeric zero distinct from unknown', () => {
    const zero = {
      snapshot: ready({ ...snapshot(), sessions: [] }),
      summary: ready({ counts: { principal_check: 0, submitted: 0, needs_revision: 0, overdue: 0 }, actionItems: [], studentItems: [] }),
      questions: ready(0), registry: registry(),
    };
    const { metrics, actions } = computeHomeMetrics(zero, NOW);
    for (const key of ['sessionsToday', 'missing', 'checkout', 'submitted', 'revisionOverdue', 'questions', 'studentsNeedingAction']) {
      expect(metrics[key], key).toMatchObject({ status: 'ready', value: 0 });
    }
    expect(actions.every((action) => action.status === 'done' && action.count === 0)).toBe(true);
  });

  it('labels the session KPI truthfully as 오늘 수업 (it counts every non-cancelled session today)', () => {
    const document = new JSDOM(`<main>${homeHtml}</main>`).window.document;
    expect(card(document, 'sessionsToday').querySelector('.home-kpi-label').textContent).toBe('오늘 수업');
    expect(html).not.toContain('오늘 수업 예정');
  });

  it('renders an unknown KPI and action as 확인 불가 without a done state or a button', async () => {
    const ctx = setupDom();
    const pending = ctx.home.refresh();
    resolveAll(ctx.queue, 0, { snapshot: {}, summary: { ...summary(), counts: null }, questions: null });
    await pending;
    for (const key of ['sessionsToday', 'missing', 'submitted', 'questions']) {
      expect(card(ctx.document, key).dataset.state, key).toBe('invalid');
      expect(value(ctx.document, key), key).toBe('—');
      expect(card(ctx.document, key).textContent, key).toContain('확인 불가');
    }
    for (const key of ['missing', 'submitted', 'questions']) {
      const row = ctx.document.querySelector(`[data-home-action="${key}"]`);
      expect(row.textContent, key).toContain('확인 불가');
      expect(row.textContent, key).not.toContain('완료');
      expect(row.querySelector('button'), key).toBeNull();
    }
    expect(ctx.document.getElementById('adminHomeStatus').textContent).toContain('확인할 수 없');
  });
});

describe('Phase E — session rows must carry canonical attendance semantics', () => {
  const base = () => ({ snapshot: ready(snapshot()), summary: ready(summary()), questions: ready(4), registry: registry() });
  const byKey = (actions) => Object.fromEntries(actions.map((action) => [action.key, action]));
  const INVALID = { status: 'invalid', value: null, detail: '확인 불가' };
  const row = (overrides = {}) => ({
    attendance_id: 'x1', status: 'scheduled', session_status: 'scheduled', open_followups: [],
    starts_at: '2026-12-08T06:00:00Z', ends_at: '2026-12-08T08:00:00Z', ...overrides,
  });
  const without = (key) => { const value = row(); delete value[key]; return value; };
  const malformedRows = {
    'empty object': [{}],
    'missing attendance_id': [without('attendance_id')],
    'empty attendance_id': [row({ attendance_id: '' })],
    'numeric attendance_id': [row({ attendance_id: 7 })],
    'duplicate attendance_id': [row(), row()],
    'unknown status': [row({ status: 'checked_in' })],
    'missing status': [without('status')],
    'unknown session_status': [row({ session_status: 'paused' })],
    'missing session_status': [without('session_status')],
    'unparseable starts_at': [row({ starts_at: 'soon' })],
    'missing ends_at': [without('ends_at')],
    'numeric starts_at': [row({ starts_at: 0 })],
    'reversed timestamps': [row({ starts_at: '2026-12-08T08:00:00Z', ends_at: '2026-12-08T06:00:00Z' })],
    'zero-length session': [row({ ends_at: '2026-12-08T06:00:00Z' })],
    'followups not an array': [row({ open_followups: 'missing' })],
    'null followups': [row({ open_followups: null })],
    'unknown followup': [row({ open_followups: ['missing', 'lunch'] })],
    'non-string followup': [row({ open_followups: [1] })],
  };

  it('marks every session KPI and action 확인 불가 when today\'s sessions are semantically malformed', () => {
    for (const [label, sessions] of Object.entries(malformedRows)) {
      const { metrics, actions } = computeHomeMetrics({ ...base(), snapshot: ready({ ...snapshot(), sessions }) }, NOW);
      for (const key of ['sessionsToday', 'missing', 'checkout']) expect(metrics[key], `${label} ${key}`).toMatchObject(INVALID);
      expect(byKey(actions).missing, label).toMatchObject({ status: 'invalid', count: null });
      expect(byKey(actions).checkout, label).toMatchObject({ status: 'invalid', count: null });
    }
  });

  it('marks missing/checkout 확인 불가 when unresolved sessions are semantically malformed, keeping 오늘 수업', () => {
    for (const [label, unresolved] of Object.entries(malformedRows)) {
      const { metrics, actions } = computeHomeMetrics({ ...base(), snapshot: ready({ ...snapshot(), unresolved_sessions: unresolved }) }, NOW);
      expect(metrics.sessionsToday, label).toMatchObject({ status: 'ready', value: 2 });
      expect(metrics.missing, label).toMatchObject(INVALID);
      expect(metrics.checkout, label).toMatchObject(INVALID);
      expect(byKey(actions).missing, label).toMatchObject({ status: 'invalid', count: null });
    }
  });

  it('rejects the same attendance row appearing in both today and unresolved instead of double-counting it', () => {
    const today = snapshot().sessions;
    const { metrics } = computeHomeMetrics({ ...base(), snapshot: ready({ ...snapshot(), unresolved_sessions: [today[0]] }) }, NOW);
    expect(metrics.sessionsToday).toMatchObject({ status: 'ready', value: 2 });
    expect(metrics.missing).toMatchObject(INVALID);
    expect(metrics.checkout).toMatchObject(INVALID);
  });

  it('accepts every canonical status, session_status and followup value plus valid empty arrays', () => {
    const sessions = ['scheduled', 'present', 'late', 'absent', 'excused'].map((status, index) => row({
      attendance_id: `v${index}`, status, open_followups: index === 1 ? ['checkout_needed', 'missing'] : [],
      checked_in_at: '2026-12-08T06:00:00Z', plan_status: 'published',
    }));
    sessions.push(row({ attendance_id: 'c1', session_status: 'cancelled' }), without('open_followups'));
    sessions.at(-1).attendance_id = 'nf';
    const unresolved = [row({ attendance_id: 'u1', status: 'present', starts_at: '2026-12-07T06:00:00Z', ends_at: '2026-12-07T08:00:00Z', open_followups: ['checkout_needed'], plan_status: 'published' })];
    const { metrics } = computeHomeMetrics({ ...base(), snapshot: ready({ ...snapshot(), sessions, unresolved_sessions: unresolved }) }, NOW);
    expect(metrics.sessionsToday).toMatchObject({ status: 'ready', value: 6 });
    expect(metrics.missing.status).toBe('ready');
    expect(metrics.checkout).toMatchObject({ status: 'ready', value: 2 });
    const empty = computeHomeMetrics({ ...base(), snapshot: ready({ ...snapshot(), sessions: [], unresolved_sessions: [] }) }, NOW);
    for (const key of ['sessionsToday', 'missing', 'checkout']) expect(empty.metrics[key], key).toMatchObject({ status: 'ready', value: 0 });
  });
});

describe('Phase E — studentItems must match the summarizeStudentOperations shape', () => {
  const base = () => ({ snapshot: ready(snapshot()), summary: ready(summary()), questions: ready(4), registry: registry() });
  const byKey = (actions) => Object.fromEntries(actions.map((action) => [action.key, action]));
  const INVALID = { status: 'invalid', value: null, detail: '확인 불가' };

  it('rejects null, empty, mis-typed, inconsistent and duplicate student rows as 확인 불가', () => {
    const counts = (overrides = {}) => ({ principal_check: 0, submitted: 1, needs_revision: 0, overdue: 0, questions: 0, ...overrides });
    const cases = {
      'null row': [null],
      'empty object': [{}],
      'array row': [[]],
      'missing name': [{ total: 1, counts: counts() }],
      'empty name': [studentItem('', counts())],
      'numeric name': [{ ...studentItem('A', counts()), name: 3 }],
      'negative total': [{ ...studentItem('A', counts()), total: -1 }],
      'fractional total': [{ ...studentItem('A', counts()), total: 1.5 }],
      'string total': [{ ...studentItem('A', counts()), total: '1' }],
      'missing counts': [{ name: 'A', total: 1 }],
      'array counts': [{ name: 'A', total: 0, counts: [] }],
      'missing known key': [{ name: 'A', total: 1, counts: { principal_check: 0, submitted: 1, needs_revision: 0, overdue: 0 } }],
      'negative count': [studentItem('A', counts({ overdue: -1, submitted: 2 }))],
      'string count': [{ name: 'A', total: 1, counts: counts({ submitted: '1' }) }],
      'total disagrees with counts': [{ name: 'A', total: 5, counts: counts() }],
      'duplicate profile ids': [studentItem('A', counts(), 'p-1'), studentItem('B', counts(), 'p-1')],
      'missing profile id': [{ ...studentItem('A', counts()), profileId: undefined }],
      'empty profile id': [studentItem('A', counts(), '')],
    };
    for (const [label, studentItems] of Object.entries(cases)) {
      const { metrics, actions } = computeHomeMetrics({ ...base(), summary: ready({ ...summary(), studentItems }) }, NOW);
      expect(metrics.studentsNeedingAction, label).toMatchObject(INVALID);
      expect(byKey(actions).students, label).toMatchObject({ status: 'invalid', count: null });
      expect(metrics.submitted, label).toMatchObject({ status: 'ready', value: 2 });
    }
  });

  it('counts two students who share a display name as two (identity is the profile UUID)', () => {
    const twins = [studentItem('김학생', { principal_check: 0, submitted: 1, needs_revision: 0, overdue: 0, questions: 0 }, 'p-1'), studentItem('김학생', { principal_check: 0, submitted: 1, needs_revision: 0, overdue: 0, questions: 0 }, 'p-2')];
    const { metrics } = computeHomeMetrics({ ...base(), summary: ready({ ...summary(), studentItems: twins }) }, NOW);
    expect(metrics.studentsNeedingAction).toMatchObject({ status: 'ready', value: 2 });
  });

  it('counts real producer-shaped rows and keeps an empty array as ready 0', () => {
    const { metrics } = computeHomeMetrics({ ...base() }, NOW);
    expect(metrics.studentsNeedingAction).toMatchObject({ status: 'ready', value: 2 });
    const empty = computeHomeMetrics({ ...base(), summary: ready({ ...summary(), studentItems: [] }) }, NOW);
    expect(empty.metrics.studentsNeedingAction).toMatchObject({ status: 'ready', value: 0 });
    expect(byKey(empty.actions).students).toMatchObject({ status: 'done', count: 0 });
  });
});

describe('Phase C — registry as a refreshed home source', () => {
  const base = () => ({ snapshot: ready(snapshot()), summary: ready(summary()), questions: ready(4) });

  it('separates registry loading, load failure and an unconnected registry', () => {
    const loading = computeHomeMetrics({ ...base(), registry: { status: 'loading' } }, NOW);
    expect(loading.metrics.enrolled).toMatchObject({ status: 'loading', value: null });
    expect(loading.students.status).toBe('loading');
    const failed = computeHomeMetrics({ ...base(), registry: { status: 'error', error: new Error('network down') } }, NOW);
    expect(failed.metrics.enrolled).toMatchObject({ status: 'error', value: null, detail: '불러오지 못했습니다' });
    expect(failed.students.status).toBe('error');
    const fixture = computeHomeMetrics({ ...base(), registry: ready({ mode: 'fixture', students: [{ status: 'active', isTestData: true }] }) }, NOW);
    expect(fixture.metrics.enrolled).toMatchObject({ status: 'unavailable', value: null, detail: '학생 운영대장 연결 전' });
    const real = computeHomeMetrics({ ...base(), registry: ready(registry()) }, NOW);
    expect(real.metrics.enrolled).toMatchObject({ status: 'ready', value: 1 });
    expect(real.students).toMatchObject({ status: 'ready', counts: { active: 1, paused: 1, returning: 0, withdrawn: 1 } });
  });

  it('Phase D — rejects malformed registry rows as 확인 불가 instead of counting them as 0', () => {
    const malformedRows = [
      [null], [42], ['s1'], [[]],
      [{ status: 'active', isTestData: false }],
      [{ id: '', status: 'active' }],
      [{ id: 7, status: 'active' }],
      [{ id: 's1', name: 5, status: 'active' }],
      [{ id: 's1' }],
      [{ id: 's1', status: 'graduated' }],
      [{ id: 's1', status: 'active', isTestData: 'no' }],
      [{ id: 's1', status: 'active' }, null],
    ];
    for (const students of malformedRows) {
      const result = computeHomeMetrics({ ...base(), registry: ready({ mode: 'persistent', students }) }, NOW);
      expect(result.metrics.enrolled, JSON.stringify(students)).toMatchObject({ status: 'invalid', value: null, detail: '확인 불가' });
      expect(result.students, JSON.stringify(students)).toMatchObject({ status: 'invalid', counts: null });
    }
    const empty = computeHomeMetrics({ ...base(), registry: ready({ mode: 'persistent', students: [] }) }, NOW);
    expect(empty.metrics.enrolled).toMatchObject({ status: 'ready', value: 0 });
    expect(empty.students).toMatchObject({ status: 'ready', counts: { active: 0, paused: 0, returning: 0, withdrawn: 0 } });
    const named = computeHomeMetrics({ ...base(), registry: ready({ mode: 'persistent', students: [{ id: 's1', name: '김학생', status: 'returning' }] }) }, NOW);
    expect(named.students).toMatchObject({ status: 'ready', counts: { returning: 1 } });
    const fixture = computeHomeMetrics({ ...base(), registry: ready({ mode: 'fixture', students: [null] }) }, NOW);
    expect(fixture.metrics.enrolled).toMatchObject({ status: 'unavailable' });
  });

  it('Phase E — rejects duplicate persistent registry ids instead of double-counting', () => {
    for (const students of [
      [{ id: 's1', status: 'active' }, { id: 's1', status: 'active' }],
      [{ id: 's1', status: 'active', isTestData: false }, { id: 's1', status: 'paused', isTestData: true }],
    ]) {
      const result = computeHomeMetrics({ ...base(), registry: ready({ mode: 'persistent', students }) }, NOW);
      expect(result.metrics.enrolled, JSON.stringify(students)).toMatchObject({ status: 'invalid', value: null, detail: '확인 불가' });
      expect(result.students).toMatchObject({ status: 'invalid', counts: null });
    }
    const unnamed = computeHomeMetrics({ ...base(), registry: ready({ mode: 'persistent', students: [{ id: 's1', status: 'active' }, { id: 's2', status: 'active' }] }) }, NOW);
    expect(unnamed.metrics.enrolled).toMatchObject({ status: 'ready', value: 2 });
  });

  it('Phase D — renders an invalid registry as 확인 불가 with no student counts', async () => {
    const dom = new JSDOM(`<main>${homeHtml}</main>`, { pretendToBeVisual: true });
    const { document } = dom.window;
    const loaders = {
      snapshot: async () => snapshot(), summary: async () => summary(), questions: async () => 4,
      registry: async () => ({ mode: 'persistent', students: [null] }),
    };
    const home = bindAdminHome(document, { loaders, now: () => NOW });
    await home.refresh();
    expect(card(document, 'enrolled').dataset.state).toBe('invalid');
    expect(value(document, 'enrolled')).toBe('—');
    expect(document.getElementById('adminHomeStudentCounts').children).toHaveLength(0);
    expect(document.getElementById('adminHomeStudentsNote').textContent).toContain('확인할 수 없');
    expect(document.getElementById('adminHomeStatus').textContent).toContain('확인할 수 없');
  });

  it('reloads the registry on every home refresh and shows a load failure distinctly', async () => {
    const dom = new JSDOM(`<main>${homeHtml}</main>`, { pretendToBeVisual: true });
    const { document } = dom.window;
    const results = [Promise.reject(new Error('network down')), Promise.resolve(registry())];
    results[0].catch(() => {});
    const loaders = {
      snapshot: vi.fn(async () => snapshot()), summary: vi.fn(async () => summary()), questions: vi.fn(async () => 4),
      registry: vi.fn(() => results.shift()),
    };
    const home = bindAdminHome(document, { loaders, now: () => NOW });
    await home.refresh();
    expect(loaders.registry).toHaveBeenCalledTimes(1);
    expect(card(document, 'enrolled').dataset.state).toBe('error');
    expect(document.getElementById('adminHomeStudentsNote').textContent).toContain('불러오지 못했습니다');
    expect(document.getElementById('adminHomeStudentsNote').textContent).not.toContain('연결되면');
    await home.refresh();
    expect(loaders.registry).toHaveBeenCalledTimes(2);
    expect(value(document, 'enrolled')).toBe('1');
  });

  it('ignores a registry result from an older home refresh', async () => {
    const dom = new JSDOM(`<main>${homeHtml}</main>`, { pretendToBeVisual: true });
    const { document } = dom.window;
    const slow = [];
    const loaders = {
      snapshot: async () => snapshot(), summary: async () => summary(), questions: async () => 4,
      registry: () => new Promise((resolveFn) => slow.push(resolveFn)),
    };
    const home = bindAdminHome(document, { loaders, now: () => NOW });
    const first = home.refresh();
    const second = home.refresh();
    slow[1](registry());
    await second;
    slow[0]({ mode: 'persistent', students: [] });
    await first; await flush();
    expect(value(document, 'enrolled')).toBe('1');
  });
});

function setupDom({ isCurrent = () => true } = {}) {
  const dom = new JSDOM(`<main>${homeHtml}</main>`, { pretendToBeVisual: true });
  const { document } = dom.window;
  const queue = { snapshot: [], summary: [], questions: [] };
  const loaders = Object.fromEntries(Object.keys(queue).map((key) => [key, vi.fn(() => {
    let resolveFn; let rejectFn;
    const promise = new Promise((res, rej) => { resolveFn = res; rejectFn = rej; });
    queue[key].push({ resolve: resolveFn, reject: rejectFn });
    return promise;
  })]));
  const navigations = [];
  const home = bindAdminHome(document, { loaders, readRegistry: registry, isCurrent, now: () => NOW, onNavigate: (view, target, options) => navigations.push([view, target, options?.filter || '']) });
  return { dom, document, queue, loaders, home, navigations };
}
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const card = (document, key) => document.querySelector(`[data-home-metric="${key}"]`);
const value = (document, key) => card(document, key).querySelector('.home-kpi-value').textContent;
const resolveAll = (queue, index, data) => {
  queue.snapshot[index].resolve(data.snapshot);
  queue.summary[index].resolve(data.summary);
  queue.questions[index].resolve(data.questions);
};

describe('전체 지표 — DOM', () => {
  it('ships only placeholders and two tabs, never sample numbers', () => {
    expect(homeStart).toBeGreaterThan(0);
    expect(homeHtml).toContain('id=adminHomeTabs');
    expect(homeHtml).not.toMatch(/재원생\s*\d|class=home-kpi-value>\d/);
    expect(html).not.toMatch(/재원생\s*96|퇴원생\s*12|김민수|이서연|박지우/);
    const document = new JSDOM(`<main>${homeHtml}</main>`).window.document;
    expect([...document.querySelectorAll('#adminHomeTabs [role=tab]')].map((tab) => tab.textContent.trim())).toEqual(['오늘 운영', '출결·학습']);
    for (const key of HOME_METRIC_KEYS) expect(card(document, key), key).not.toBeNull();
    expect([...document.querySelectorAll('.home-kpi-value')].every((node) => !/\d/.test(node.textContent))).toBe(true);
    expect(homeHtml).not.toMatch(/sparkline|trend|월간/);
  });

  it('shows loading inside each card, then publishes real values', async () => {
    const ctx = setupDom();
    const pending = ctx.home.refresh();
    expect(card(ctx.document, 'missing').dataset.state).toBe('loading');
    expect(value(ctx.document, 'missing')).toBe('…');
    resolveAll(ctx.queue, 0, { snapshot: snapshot(), summary: summary(), questions: 4 });
    await pending;
    expect(card(ctx.document, 'missing').dataset.state).toBe('ready');
    expect(value(ctx.document, 'missing')).toBe('1');
    expect(value(ctx.document, 'sessionsToday')).toBe('2');
    expect(value(ctx.document, 'revisionOverdue')).toBe('4');
    expect(card(ctx.document, 'revisionOverdue').textContent).toContain('수정 대기 3 · 미제출 지연 1');
    expect(value(ctx.document, 'enrolled')).toBe('1');
    expect(ctx.document.getElementById('adminHomeStudentCounts').textContent).toContain('휴원');
  });

  it('ignores an older refresh that settles after a newer one', async () => {
    const ctx = setupDom();
    const first = ctx.home.refresh();
    const second = ctx.home.refresh();
    resolveAll(ctx.queue, 1, { snapshot: snapshot(), summary: summary(), questions: 4 });
    await second;
    resolveAll(ctx.queue, 0, { snapshot: { ...snapshot(), sessions: [] }, summary: { ...summary(), counts: { principal_check: 0, submitted: 9, needs_revision: 0, overdue: 0 } }, questions: 99 });
    await first; await flush();
    expect(value(ctx.document, 'submitted')).toBe('2');
    expect(value(ctx.document, 'questions')).toBe('4');
    expect(value(ctx.document, 'sessionsToday')).toBe('2');
  });

  it('does not publish into the home after the operator navigated away', async () => {
    let current = true;
    const ctx = setupDom({ isCurrent: () => current });
    const pending = ctx.home.refresh();
    current = false;
    resolveAll(ctx.queue, 0, { snapshot: snapshot(), summary: summary(), questions: 4 });
    await pending;
    expect(value(ctx.document, 'submitted')).toBe('…');
  });

  it('keeps an error inside the card layout and never marks unknown work as done', async () => {
    const ctx = setupDom();
    const pending = ctx.home.refresh();
    ctx.queue.snapshot[0].resolve(snapshot());
    ctx.queue.summary[0].reject(new Error('network down'));
    ctx.queue.questions[0].resolve(0);
    await pending;
    expect(card(ctx.document, 'submitted').dataset.state).toBe('error');
    expect(value(ctx.document, 'submitted')).toBe('—');
    expect(card(ctx.document, 'submitted').textContent).toContain('불러오지 못했습니다');
    const review = ctx.document.querySelector('[data-home-action="submitted"]');
    expect(review.textContent).not.toContain('완료');
    expect(review.querySelector('button')).toBeNull();
    const questions = ctx.document.querySelector('[data-home-action="questions"]');
    expect(questions.textContent).toContain('완료');
    expect(questions.querySelector('button')).toBeNull();
  });

  it('routes a non-zero action to its standalone screen with the matching filter', async () => {
    const ctx = setupDom();
    const pending = ctx.home.refresh();
    resolveAll(ctx.queue, 0, { snapshot: snapshot(), summary: summary(), questions: 4 });
    await pending;
    const button = ctx.document.querySelector('[data-home-action="revision"] button');
    expect(button.textContent).toContain('3');
    button.click();
    ctx.document.querySelector('[data-home-action="missing"] button').click();
    // 출석 미확인 opens exactly its bucket (missing) on 오늘 출결.
    expect(ctx.navigations).toEqual([['manage', 'action', 'needs_revision'], ['today-attendance', '', 'missing']]);
  });

  it('retires detached Home action controls as soon as a newer refresh starts', async () => {
    const ctx = setupDom();
    const first = ctx.home.refresh();
    resolveAll(ctx.queue, 0, { snapshot: snapshot(), summary: summary(), questions: 4 });
    await first;
    const detached = ctx.document.querySelector('[data-home-action="missing"] button');
    const second = ctx.home.refresh();
    expect(detached.isConnected).toBe(false);
    detached.click();
    expect(ctx.navigations).toEqual([]);
    resolveAll(ctx.queue, 1, { snapshot: snapshot(), summary: summary(), questions: 4 });
    await second;
    detached.click();
    expect(ctx.navigations).toEqual([]);
  });

  it('switches KPI tabs with click and arrow keys', () => {
    const ctx = setupDom();
    const tabs = [...ctx.document.querySelectorAll('#adminHomeTabs [role=tab]')];
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(ctx.document.getElementById('adminHomeLearning').hidden).toBe(true);
    tabs[0].dispatchEvent(new ctx.dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(ctx.document.activeElement).toBe(tabs[1]);
    expect(ctx.document.getElementById('adminHomeToday').hidden).toBe(true);
    expect(ctx.document.getElementById('adminHomeLearning').hidden).toBe(false);
    tabs[0].click();
    expect(ctx.document.getElementById('adminHomeToday').hidden).toBe(false);
  });

  it('is wired through admin.js with read-only sources and the navigation gate', () => {
    expect(adminJs).toContain("import { bindAdminHome } from './admin-home.js'");
    expect(adminJs).toMatch(/function refreshAdminHome\(navigation\)/);
    expect(adminJs).toContain("supabase.rpc('admin_today_operations')");
    expect(adminJs).toMatch(/isCurrent: \(\) => isCurrentAdminNavigation\(adminHomeNavigation\)/);
    expect(homeJs).not.toMatch(/\.from\(|\.rpc\(|innerHTML/);
    expect(css).toMatch(/\.home-kpi-grid\{[^}]*grid-template-columns:repeat\(auto-fill,minmax\(230px,1fr\)\)/);
    expect(css).toMatch(/\.home-tab\{[^}]*min-height:44px/);
    expect(css).toMatch(/\.home-action button\{[^}]*min-height:44px/);
  });
});
