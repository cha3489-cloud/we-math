// @vitest-environment jsdom
// 제출 검토 queue and the operations summary (후속 확인 · 학생별 현재 상태 · legacy Home learning
// numbers) fail closed on a malformed submission relation, through the real admin.js. One bad row
// makes the destination unavailable and clears what an earlier successful load had published.
import { describe, expect, it, vi } from 'vitest';
import { adminAuthMock, adminClientMock, bootAdmin, flushAdmin } from './helpers/admin-app-harness.js';

vi.mock('../src/portal/client.js', async () => (await import('./helpers/admin-app-harness.js')).adminClientMock());
vi.mock('../src/auth.js', async () => (await import('./helpers/admin-app-harness.js')).adminAuthMock());
void adminClientMock; void adminAuthMock;

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const profile = (n) => ({ name: `학생${n}`, suspended_at: null, students: null });
const submission = (n, attempt, status = 'submitted') => ({
  id: uuid(5000 + n), attempt_no: attempt, status, body: '풀이', file_paths: [], submitted_at: `2026-12-0${attempt}T01:00:00+00:00`, reviewed_at: null,
});
const assignment = (n, submissions, extra = {}) => ({
  id: uuid(1000 + n), student_id: uuid(100 + n), title: `과제${n}`, due_at: null, profiles: profile(n), submissions, ...extra,
});
// Two submitted (one on its 2nd attempt), one needs_revision (follow-up), one overdue (follow-up).
const validRows = () => [
  assignment(1, [submission(1, 1)]),
  assignment(2, [submission(2, 1, 'needs_revision'), submission(3, 2)]),
  assignment(3, [submission(4, 1, 'needs_revision')]),
  assignment(4, [], { due_at: '2026-12-07T00:00:00+00:00' }),
];

const nav = async (view, target = '') => {
  const selector = `#adminSidebar [data-admin-view="${view}"]${target ? `[data-admin-target="${target}"]` : ''}`;
  document.querySelector(selector).click();
  await flushAdmin(60);
};
const queueTitles = () => [...document.querySelectorAll('#queue .queue-row span:not(.meta)')].map((node) => node.textContent);
const actionTitles = () => [...document.querySelectorAll('#actionItems article .workflow-title')].map((node) => node.textContent);

async function bootValid() {
  const booted = await bootAdmin({ configure: (fake) => { fake.tables.assignments = validRows(); } });
  await nav('review');
  expect(queueTitles()).toEqual(['과제1', '과제2']);
  document.querySelector('#queue .queue-row').click();
  await flushAdmin(30);
  expect(document.getElementById('reviewDetail').hidden).toBe(false);
  await nav('manage');
  expect(actionTitles().sort()).toEqual(['과제3', '과제4']);
  return booted;
}

const bad = {
  'a primitive submission': (rows) => [...rows, assignment(9, ['submitted'])],
  'a to-one submissions object': (rows) => [...rows, assignment(9, submission(9, 1))],
  'null submissions': (rows) => [...rows, assignment(9, null)],
  'an unknown status': (rows) => [...rows, assignment(9, [submission(9, 1, 'pending')])],
  'a missing attempt_no': (rows) => [...rows, assignment(9, [(({ attempt_no: _a, ...s }) => s)(submission(9, 1))])],
  'a duplicate attempt_no': (rows) => [...rows, assignment(9, [submission(9, 1, 'needs_revision'), { ...submission(10, 1), status: 'submitted' }])],
  'a duplicate submission id': (rows) => [...rows, assignment(9, [{ ...submission(1, 1) }])],
  'a malformed submitted_at': (rows) => [...rows, assignment(9, [{ ...submission(9, 1), submitted_at: 'not-a-time' }])],
  'a malformed due_at': (rows) => [...rows, assignment(9, [], { due_at: '어제' })],
  'a primitive profile': (rows) => [...rows, assignment(9, [], { profiles: '학생9' })],
};

describe('malformed submission relations make 제출 검토 and 후속 확인 unavailable (and clear prior rows)', () => {
  for (const [label, corrupt] of Object.entries(bad)) {
    it(label, async () => {
      const { fake } = await bootValid();
      fake.tables.assignments = corrupt(validRows());
      await nav('review');
      expect(queueTitles()).toEqual([]);
      expect(document.getElementById('reviewDetail').hidden).toBe(true);
      expect(document.getElementById('queueEmpty').hidden).toBe(true);
      expect(document.getElementById('queuePopulation').textContent).toContain('확인할 수 없어');
      await nav('manage');
      expect(actionTitles()).toEqual([]);
      expect(document.getElementById('actionSummaryCount').textContent).toBe('확인 불가');
      expect(document.getElementById('actionEmpty').hidden).toBe(true);
      expect(document.querySelectorAll('#studentStatusItems article')).toHaveLength(0);
      expect(document.getElementById('studentStatusSummaryCount').textContent).toBe('확인 불가');
    });
  }

  it('clears prior review rows and controls when the current reload fails at the database boundary', async () => {
    const { fake } = await bootValid();
    fake.tableHandlers.assignments = () => ({ data: null, error: { code: '08006', message: 'network down' } });
    await nav('review');
    expect(queueTitles()).toEqual([]);
    expect(document.getElementById('reviewDetail').hidden).toBe(true);
    expect(document.getElementById('queueEmpty').hidden).toBe(true);
    expect(document.getElementById('noSelection').hidden).toBe(true);
    expect(document.getElementById('adminError').textContent).toContain('network down');
  });

  it('clears prior manage actions and student status after a current database or network error', async () => {
    const { fake } = await bootValid();
    expect(actionTitles().length).toBeGreaterThan(0);
    fake.tableHandlers.assignments = () => ({ data: null, error: { code: '08006', message: 'network down' } });
    await nav('manage');
    expect(actionTitles()).toEqual([]);
    expect(document.getElementById('actionSummaryCount').textContent).toBe('확인 불가');
    expect(document.querySelectorAll('#studentStatusItems article')).toHaveLength(0);
    expect(document.getElementById('studentStatusSummaryCount').textContent).toBe('확인 불가');
    expect(document.getElementById('adminError').textContent).toContain('network down');
  });

  it('the legacy Home learning numbers are not a number or 완료 for a malformed batch', async () => {
    await bootAdmin({ configure: (fake) => { fake.tables.assignments = bad['an unknown status'](validRows()); } });
    for (const key of ['submitted', 'principalCheck', 'revision', 'overdue', 'students']) {
      const state = document.querySelector(`[data-home-action="${key}"]`).dataset.state;
      expect(['error', 'invalid'], key).toContain(state);
    }
  });

  it('the valid canonical fixtures still classify exactly as before', async () => {
    await bootValid();
    expect(document.getElementById('actionSummaryCount').textContent).not.toBe('확인 불가');
  });
});
