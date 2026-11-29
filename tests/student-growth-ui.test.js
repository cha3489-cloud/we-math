// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isGrowthBackendMissing, renderGrowth, loadGrowth, growthEnabled } from '../src/portal/growth.js';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const html = read('student/index.html');
const css = read('src/portal/portal.css');

function mountPage() {
  document.documentElement.innerHTML = html.replace(/^<!doctype html>/i, '').replace(/<script[\s\S]*?<\/script>/g, '');
  return document;
}
const $ = (id) => document.getElementById(id);
const text = (id) => $(id).textContent.replace(/\s+/g, ' ').trim();
const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

const READY = {
  status: 'ready', today: '2026-11-26', week_start: '2026-11-23', week_end: '2026-11-29',
  planned_days: 3, completed_days: 2,
  today_plan: { has_plan: true, total: 4, confirmed: 1, submitted: 2 },
  total_points: 210, points_by_rule: { daily_plan_complete: 140, redo_success: 20, weekly_plan_complete: 50 },
  avatar_level: 2, level_floor: 120, next_level_at: 300, next_level_points: 90,
  growth_stage: { current: 'start', completed_days_total: 7, recent_planned_days: 4, recent_completed_days: 2 },
  recent: [
    { rule_code: 'weekly_plan_complete', points: 50, earned_on: '2026-11-24', created_at: '2026-11-24T00:10:00Z' },
    { rule_code: 'daily_plan_complete', points: 20, earned_on: '2026-11-23', created_at: '2026-11-23T09:00:00Z' },
    { rule_code: 'redo_success', points: 10, earned_on: '2026-11-23', created_at: '2026-11-23T08:00:00Z' },
  ],
};
const LEAKS = /\[object Object\]|undefined|null|NaN/;

beforeEach(() => mountPage());

describe('student page structure', () => {
  it('keeps every existing binding ID and places the growth panel between the hero and the assignment groups', () => {
    for (const id of ['logout', 'login', 'loginForm', 'phone', 'pin', 'loginError', 'pinChange', 'pinChangeForm', 'newPin', 'confirmPin', 'pinChangeError',
      'dashboard', 'studentGreeting', 'studentName', 'summary', 'globalError', 'empty', 'groupRedo', 'groupOpen', 'groupReview', 'groupDone',
      'viewerOverlay', 'viewerTitle', 'viewerClose', 'viewerImage', 'viewerFrame', 'viewerError']) {
      expect($(id), id).not.toBeNull();
    }
    const panel = $('growthPanel');
    expect(panel).not.toBeNull();
    expect(panel.closest('#dashboard')).not.toBeNull();
    const order = (a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING;
    expect(order(document.querySelector('.student-hero'), panel)).toBeTruthy();
    expect(order(panel, $('groupRedo'))).toBeTruthy();
    expect(order(panel, $('globalError'))).toBeTruthy();
    expect(panel.hidden).toBe(true);
    expect($('growthStatus').getAttribute('role')).toBe('status');
    expect(document.querySelector('.mobile-action-bar')).not.toBeNull();
  });

  it('styles the panel in the Clear Progress palette with mobile-safe, accessible rules', () => {
    expect(css).toMatch(/[.]growth-panel\{[^}]*background:#f[0-9a-f]{5}/i);
    expect(css).toMatch(/--sequence-blue:#[0-9a-f]{6}/i);
    expect(css).toMatch(/[.]growth-grid\{[^}]*grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,[0-9]+px\),1fr\)\)/);
    expect(css).toMatch(/[.]growth-panel[^{]*\{[^}]*word-break:keep-all/);
    expect(css).toMatch(/[.]growth-panel[^{]*\{[^}]*overflow-wrap:anywhere/);
    expect(css).toMatch(/#growthRetry\{[^}]*min-height:44px/);
    expect(css).toMatch(/prefers-reduced-motion:reduce\)\{[^}]*[.]growth-meter-fill\{transition:none/);
    expect(css).not.toMatch(/growth[^{]*\{[^}]*(?:neon|rainbow|confetti|text-shadow)/i);
  });
});

describe('isGrowthBackendMissing', () => {
  it('only recognizes the exact missing summary function', () => {
    expect(isGrowthBackendMissing({ code: 'PGRST202', message: 'Could not find the function public.student_growth_summary without parameters in the schema cache' })).toBe(true);
    expect(isGrowthBackendMissing({ code: '42883', message: 'function public.student_growth_summary() does not exist' })).toBe(true);
    expect(isGrowthBackendMissing({ code: 'PGRST202', message: 'Could not find the function public.student_today_learning_plan' })).toBe(false);
    expect(isGrowthBackendMissing({ code: '42883', message: 'function public.other() does not exist' })).toBe(false);
    expect(isGrowthBackendMissing({ code: '42501', message: 'permission denied for function student_growth_summary' })).toBe(false);
    expect(isGrowthBackendMissing({ code: 'PGRST301', message: 'JWT expired' })).toBe(false);
    expect(isGrowthBackendMissing(new TypeError('Failed to fetch'))).toBe(false);
    expect(isGrowthBackendMissing(null)).toBe(false);
  });
});

describe('renderGrowth', () => {
  it('renders today confirmed/total with submitted shown separately as teacher review', () => {
    renderGrowth(document, { kind: 'data', summary: READY });
    expect($('growthPanel').hidden).toBe(false);
    expect($('growthBody').hidden).toBe(false);
    expect(text('growthTodayCount')).toBe('1/4');
    expect($('growthTodayBar').getAttribute('aria-valuenow')).toBe('25');
    expect(text('growthTodayNote')).toContain('선생님 확인 중 2개');
    expect(text('growthTodayNote')).not.toMatch(/완료 3|3\/4/);
  });

  it('describes the weekly bonus only as condition progress for the open week', () => {
    renderGrowth(document, { kind: 'data', summary: READY });
    expect(text('growthWeekCount')).toBe('2/3');
    expect(text('growthWeekRange')).toBe('11.23(월)–11.29(일)');
    const note = text('growthWeekNote');
    expect(note).toContain('달성 조건 진행');
    expect(note).toContain('+50P');
    expect(note).not.toMatch(/적립됐|적립되었|받았/);
    renderGrowth(document, { kind: 'data', summary: { ...READY, planned_days: 2, completed_days: 2 } });
    expect(text('growthWeekNote')).toContain('주가 끝난 뒤');
    expect(text('growthWeekNote')).not.toMatch(/적립됐|적립되었|받았/);
  });

  it('shows total points, level and progress toward the next level', () => {
    renderGrowth(document, { kind: 'data', summary: READY });
    expect(text('growthPoints')).toBe('210P');
    expect(text('growthLevel')).toBe('Lv2');
    expect($('growthLevelBar').getAttribute('aria-valuenow')).toBe('50');
    expect(text('growthLevelNote')).toBe('Lv3까지 90P');
    renderGrowth(document, { kind: 'data', summary: { ...READY, total_points: 2600, avatar_level: 8, level_floor: 2400, next_level_at: null, next_level_points: null } });
    expect(text('growthLevel')).toBe('Lv8');
    expect($('growthLevelBar').getAttribute('aria-valuenow')).toBe('100');
    expect(text('growthLevelNote')).toContain('최고 레벨');
  });

  it('separates the growth stage from points and gives one next action, with later stages locked', () => {
    renderGrowth(document, { kind: 'data', summary: READY });
    expect(text('growthStageName')).toBe('시작하기');
    expect(text('growthStageNext')).toContain('50%');
    expect(text('growthStageNext')).toContain('70%');
    const items = [...$('growthStageList').children];
    expect(items.map((li) => li.dataset.state)).toEqual(['done', 'next', 'locked', 'locked']);
    expect(items[2].textContent).toContain('기록이 더 쌓이면');
    renderGrowth(document, { kind: 'data', summary: { ...READY, growth_stage: { current: 'none', completed_days_total: 0, recent_planned_days: 0, recent_completed_days: 0 } } });
    expect(text('growthStageName')).toBe('시작 전');
    expect(text('growthStageNext')).toContain('선생님 확인');
  });

  it('lists recent ledger entries with readable labels', () => {
    renderGrowth(document, { kind: 'data', summary: READY });
    const rows = [...$('growthRecent').children].map((li) => li.textContent.replace(/\s+/g, ' ').trim());
    expect(rows).toEqual(['주간 계획 완주 +50P 11.24', '하루 계획 완료 +20P 11.23', '재풀이 확인 +10P 11.23']);
    expect($('growthRecentEmpty').hidden).toBe(true);
  });

  it('shows honest no-plan and note-only states', () => {
    renderGrowth(document, { kind: 'data', summary: { ...READY, planned_days: 0, completed_days: 0, today_plan: { has_plan: false, total: 0, confirmed: 0, submitted: 0 }, total_points: 0, avatar_level: 1, level_floor: 0, next_level_at: 120, next_level_points: 120, recent: [] } });
    expect(text('growthTodayCount')).toBe('-');
    expect(text('growthTodayNote')).toContain('오늘 공개된 학습계획이 아직 없어요');
    expect(text('growthWeekNote')).toContain('이번 주 공개된 계획일이 아직 없어요');
    expect($('growthRecentEmpty').hidden).toBe(false);
    expect($('growthRecent').children.length).toBe(0);
    renderGrowth(document, { kind: 'data', summary: { ...READY, today_plan: { has_plan: true, total: 0, confirmed: 0, submitted: 0 } } });
    expect(text('growthTodayCount')).toBe('-');
    expect(text('growthTodayNote')).toContain('확인할 계획 항목이 없어요');
  });

  it('renders loading, unlinked, missing-backend and error states without the data body', () => {
    renderGrowth(document, { kind: 'loading' });
    expect($('growthPanel').getAttribute('aria-busy')).toBe('true');
    expect(text('growthStatus')).toContain('불러오는 중');
    expect($('growthBody').hidden).toBe(true);
    renderGrowth(document, { kind: 'data', summary: { status: 'unlinked' } });
    expect($('growthPanel').getAttribute('aria-busy')).toBe('false');
    expect(text('growthStatus')).toContain('연결');
    expect($('growthBody').hidden).toBe(true);
    renderGrowth(document, { kind: 'missing' });
    expect(text('growthStatus')).toContain('성장 기록 준비 중');
    expect($('growthRetry').hidden).toBe(true);
    renderGrowth(document, { kind: 'error' });
    expect(text('growthStatus')).toContain('불러오지 못했어요');
    expect($('growthStatus').classList.contains('growth-status-error')).toBe(true);
    expect($('growthRetry').hidden).toBe(false);
    expect($('globalError').textContent).toBe('');
    renderGrowth(document, { kind: 'data', summary: { status: 'weird' } });
    expect(text('growthStatus')).toContain('불러오지 못했어요');
  });

  it('never leaks object/undefined/null/NaN text for malformed payloads', () => {
    renderGrowth(document, { kind: 'data', summary: {
      status: 'ready', today: null, week_start: { x: 1 }, week_end: undefined, planned_days: 'abc', completed_days: null,
      today_plan: { has_plan: true, total: { a: 1 }, confirmed: undefined, submitted: NaN },
      total_points: { n: 1 }, avatar_level: 'x', level_floor: null, next_level_at: undefined, next_level_points: {},
      growth_stage: null, recent: [{ rule_code: 'praise', points: 5 }, { rule_code: 'redo_success', points: { v: 1 }, earned_on: { d: 1 } }, null, 'x'],
    } });
    const panelText = $('growthPanel').textContent;
    expect(panelText).not.toMatch(LEAKS);
    expect(panelText).not.toContain('praise');
    for (const el of $('growthPanel').querySelectorAll('[aria-valuenow]')) expect(el.getAttribute('aria-valuenow')).toMatch(/^\d+$/);
  });

  it('escapes nothing it does not need to: all copy is set as text, never HTML', () => {
    renderGrowth(document, { kind: 'data', summary: { ...READY, recent: [{ rule_code: '<img src=x onerror=alert(1)>', points: 10, earned_on: '2026-11-23' }] } });
    expect($('growthPanel').querySelector('img[src=x]')).toBeNull();
  });
});

describe('loadGrowth', () => {
  it('renders ready data from the RPC', async () => {
    await loadGrowth(document, { rpc: async () => ({ data: READY, error: null }) });
    expect(text('growthTodayCount')).toBe('1/4');
  });

  it('falls back to "준비 중" only for the exact missing backend', async () => {
    await loadGrowth(document, { rpc: async () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.student_growth_summary without parameters in the schema cache' } }) });
    expect(text('growthStatus')).toContain('성장 기록 준비 중');
    await loadGrowth(document, { rpc: async () => ({ data: null, error: { code: '42501', message: 'permission denied' } }) });
    expect(text('growthStatus')).toContain('불러오지 못했어요');
    await loadGrowth(document, { rpc: async () => { throw new TypeError('Failed to fetch'); } });
    expect(text('growthStatus')).toContain('불러오지 못했어요');
    expect($('globalError').textContent).toBe('');
  });

  it('ignores a stale response that resolves after a newer load', async () => {
    let release;
    const slow = loadGrowth(document, { rpc: () => new Promise((r) => { release = r; }) });
    await loadGrowth(document, { rpc: async () => ({ data: READY, error: null }) });
    release({ data: { status: 'unlinked' }, error: null });
    await slow;
    expect(text('growthTodayCount')).toBe('1/4');
    expect($('growthBody').hidden).toBe(false);
  });

  it('retries from the error state with the same RPC', async () => {
    const rpc = vi.fn().mockResolvedValueOnce({ data: null, error: { code: '500', message: 'boom' } }).mockResolvedValueOnce({ data: READY, error: null });
    await loadGrowth(document, { rpc });
    $('growthRetry').click();
    await flush();
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(text('growthTodayCount')).toBe('1/4');
  });

  it('keeps the panel hidden and never calls the RPC when the feature flag is off', async () => {
    expect(growthEnabled({})).toBe(true);
    expect(growthEnabled({ VITE_STUDENT_GROWTH: 'off' })).toBe(false);
    const rpc = vi.fn();
    await loadGrowth(document, { rpc, enabled: false });
    expect(rpc).not.toHaveBeenCalled();
    expect($('growthPanel').hidden).toBe(true);
  });
});

// ── student.js integration: the existing assignment flow is untouched by the growth panel ──
const ASSIGNMENT = {
  id: 'a1', title: '일차방정식 p.30', description: '1~10번', due_at: '2026-11-30T10:00:00Z', attachment_paths: [],
  submissions: [{ id: 's1', attempt_no: 1, status: 'submitted', body: '풀이', file_paths: ['u/a1/x-photo.png'], submitted_at: '2026-11-26T09:00:00Z', reviewed_at: null, feedback: [] }],
};
const ASSIGNMENT_OPEN = { id: 'a2', title: '연립방정식 p.40', description: '', due_at: null, attachment_paths: [], submissions: [] };

function fakeSupabase({ rpcResult }) {
  const query = (table) => {
    const chain = {
      select: () => chain, eq: () => chain, order: async () => ({ data: [ASSIGNMENT, ASSIGNMENT_OPEN], error: null }),
      single: async () => (table === 'user_roles' ? { data: { role: 'student' }, error: null } : { data: { name: '학생', must_change_pin: false }, error: null }),
      insert: async () => ({ error: null }),
    };
    return chain;
  };
  return {
    from: vi.fn(query),
    rpc: vi.fn(async () => (typeof rpcResult === 'function' ? rpcResult() : rpcResult)),
    storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: 'https://example.test/signed' }, error: null }), upload: async () => ({ error: null }), remove: async () => ({}) }) },
    auth: { getUser: async () => ({ data: { user: { id: 'u' } }, error: null }) },
  };
}

async function bootStudent(rpcResult) {
  vi.resetModules();
  const supabase = fakeSupabase({ rpcResult });
  vi.doMock('../src/portal/client.js', () => ({ supabase, invokeAuthenticated: vi.fn(), isMissingFeedbackSourceColumn: () => false }));
  vi.doMock('../src/auth.js', () => ({ currentUserOrNull: async () => ({ id: 'u' }), signIn: vi.fn(), signOut: vi.fn() }));
  await import('../src/portal/student.js');
  await flush();
  return supabase;
}

describe('student dashboard with the growth panel', () => {
  afterEach(() => { vi.doUnmock('../src/portal/client.js'); vi.doUnmock('../src/auth.js'); });

  it('renders assignments and the growth summary from the self-only RPC', async () => {
    const supabase = await bootStudent({ data: READY, error: null });
    expect($('dashboard').hidden).toBe(false);
    expect($('groupReview').hidden).toBe(false);
    expect($('groupOpen').querySelectorAll('.card').length).toBe(1);
    expect($('groupReview').textContent).toContain('일차방정식 p.30');
    expect(document.querySelector('.mobile-action-bar').hidden).toBe(false);
    expect(supabase.rpc).toHaveBeenCalledWith('student_growth_summary');
    expect(supabase.from.mock.calls.map((c) => c[0])).not.toContain('growth_point_ledger');
    expect(text('growthTodayCount')).toBe('1/4');
    // The existing file viewer still opens from the submitted card.
    [...$('groupReview').querySelectorAll('button')].find((b) => b.textContent.includes('내 제출 파일 보기')).click();
    await flush();
    expect($('viewerOverlay').hidden).toBe(false);
    expect($('viewerImage').src).toBe('https://example.test/signed');
  });

  it('keeps the assignment screen working when the growth backend is not migrated yet', async () => {
    await bootStudent({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.student_growth_summary without parameters in the schema cache' } });
    expect($('dashboard').hidden).toBe(false);
    expect($('groupOpen').hidden).toBe(false);
    expect(text('growthStatus')).toContain('성장 기록 준비 중');
    expect($('globalError').textContent).toBe('');
    expect($('loginError').textContent).toBe('');
  });

  it('shows a growth-area error, not a login or global error, when the RPC fails', async () => {
    await bootStudent(() => { throw new TypeError('Failed to fetch'); });
    expect($('dashboard').hidden).toBe(false);
    expect($('groupOpen').hidden).toBe(false);
    expect(text('growthStatus')).toContain('불러오지 못했어요');
    expect($('globalError').textContent).toBe('');
    expect($('loginError').textContent).toBe('');
  });
});

describe('student bundle sources', () => {
  const sources = ['src/portal/student.js', 'src/portal/growth.js', 'src/portal/client.js', 'src/portal/domain.js', 'src/auth.js', 'student/index.html'].map(read).join('\n');
  it('contains no service role, Notion secret, private table query or other-student data', () => {
    expect(sources).not.toMatch(/service_role|SERVICE_ROLE|NOTION|notion_|secret_[A-Za-z0-9]{10,}/);
    expect(sources).not.toMatch(/from\(['"]growth_point_ledger['"]\)/);
    expect(sources).not.toMatch(/private[.]/);
    expect(sources).not.toMatch(/service_growth_weekly_tick|process_weekly_growth/);
    expect(sources).not.toMatch(/rank|nickname|leaderboard|순위|닉네임/i);
    expect(read('src/portal/growth.js')).not.toMatch(/student_id|account_profile_id/);
  });
  it('never labels dwell or device time as study time', () => {
    expect(read('src/portal/growth.js')).not.toMatch(/학습시간|공부 시간|체류/);
  });
});
