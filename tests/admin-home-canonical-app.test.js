// @vitest-environment jsdom
// Admin Home through the real admin.js wiring: the canonical admin_home_snapshot_v1 RPC is
// preferred; the legacy multi-request loaders run only when that exact RPC is missing.
import { describe, expect, it, vi } from 'vitest';
import { adminAuthMock, adminClientMock, bootAdmin, flushAdmin, sidebarItem, openQuestionRows } from './helpers/admin-app-harness.js';
import { ADMIN_HOME_SNAPSHOT_METRIC_KEYS } from '../src/portal/admin-home-snapshot.js';

vi.mock('../src/portal/client.js', async () => (await import('./helpers/admin-app-harness.js')).adminClientMock());
vi.mock('../src/auth.js', async () => (await import('./helpers/admin-app-harness.js')).adminAuthMock());
void adminClientMock; void adminAuthMock;

const ACCOUNT_LINKED = new Set(['assignments_principal_check', 'assignments_submitted', 'assignments_needs_revision', 'assignments_overdue', 'questions_open', 'students_needing_action']);
function payload(questions = 4) {
  const counts = { students_active: 21, questions_open: questions, attendance_missing_today: 1, attendance_missing: 1, sessions_today: 3 };
  return {
    version: 'admin_home_snapshot.v1', generated_at: '2026-12-08T08:00:00.000000Z', as_of_day: '2026-12-08',
    metrics: ADMIN_HOME_SNAPSHOT_METRIC_KEYS.map((key) => ({ key, count: counts[key] ?? 0, excluded_test: 0, unlinked: ACCOUNT_LINKED.has(key) ? 0 : null })),
    needs_action_students: [],
  };
}
const home = (key) => document.querySelector(`[data-home-metric="${key}"]`);
const value = (key) => home(key).querySelector('.home-kpi-value').textContent;
const calls = (fake, name) => fake.rpcCalls.filter(([fn]) => fn === name);

describe('Admin Home — canonical snapshot through admin.js', () => {
  it('renders the canonical snapshot with one RPC and no legacy home requests', async () => {
    const { fake, byId } = await bootAdmin({ configure: (f) => { f.rpcHandlers.admin_home_snapshot_v1 = () => ({ data: payload(), error: null }); } });
    expect(calls(fake, 'admin_home_snapshot_v1')).toEqual([['admin_home_snapshot_v1', undefined]]);
    expect(calls(fake, 'admin_today_operations')).toEqual([]);
    expect(fake.queries.filter((q) => q.table === 'questions' && q.head)).toEqual([]);
    expect(value('enrolled')).toBe('21');
    expect(value('questions')).toBe('4');
    expect(value('missing')).toBe('1');
    expect(document.querySelector('[data-home-action="questions"] button').textContent).toContain('4건');
    expect(byId('adminHomeStatus').textContent).toBe('');
  });

  it('falls back to the legacy loaders on a database without the RPC (exact PGRST202)', async () => {
    const { fake } = await bootAdmin({ configure: (f) => { f.tables.questions = openQuestionRows(5); } });
    expect(calls(fake, 'admin_home_snapshot_v1')).toHaveLength(1);
    expect(calls(fake, 'admin_today_operations')).toHaveLength(1);
    expect(value('questions')).toBe('5');
  });

  it('keeps a permission error visible and never runs the fallback', async () => {
    const { fake, byId } = await bootAdmin({ configure: (f) => {
      f.tables.questions = openQuestionRows(5);
      f.rpcHandlers.admin_home_snapshot_v1 = () => ({ data: null, error: { code: '42501', message: 'admin required' } });
    } });
    expect(calls(fake, 'admin_today_operations')).toEqual([]);
    expect(home('questions').dataset.state).toBe('error');
    expect(value('questions')).toBe('—');
    expect(document.querySelector('[data-home-action="questions"]').textContent).not.toContain('완료');
    expect(byId('adminHomeStatus').textContent).toContain('불러오지 못했습니다');
  });

  it('shows a malformed body as 확인 불가 and reloads the snapshot when returning home', async () => {
    let body = { ...payload(), version: 'admin_home_snapshot.v2' };
    const { fake, byId } = await bootAdmin({ configure: (f) => { f.rpcHandlers.admin_home_snapshot_v1 = () => ({ data: body, error: null }); } });
    expect(home('questions').dataset.state).toBe('invalid');
    expect(calls(fake, 'admin_today_operations')).toEqual([]);
    body = payload(7);
    sidebarItem('질문').click();
    await flushAdmin();
    byId('adminViewBack').click();
    await flushAdmin();
    expect(calls(fake, 'admin_home_snapshot_v1')).toHaveLength(2);
    expect(value('questions')).toBe('7');
  });
});
