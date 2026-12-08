import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindStudentRegistry, TEST_STUDENTS } from '../src/portal/student-registry.js';
import { bindStudent360 } from '../src/portal/student-360-detail.js';
import { createStudent360Repository } from '../src/portal/student-360-repository.js';
import { isStudent360BackendMissing, STUDENT_360_SECTIONS, describeHistoryItem } from '../src/portal/student-360.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const css = readFileSync(resolve(root, 'src/portal/portal.css'), 'utf8');
const start = html.indexOf('<section id=studentsSection');
const sectionHtml = html.slice(start, html.indexOf('<!-- /studentsSection -->', start));
const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

const SA = '11111111-1111-4111-8111-111111111111';
const SB = '22222222-2222-4222-8222-222222222222';
const student = (id, name, patch = {}) => ({
  id, name, status: 'active', grade: '중2', school: '테스트중', course: '중2 심화', classGroup: 'A반', guardianName: '어머니',
  guardianPhone: '010-1111-2222', registeredOn: '2026-03-02', note: '내부메모', isTestData: false, accountProfileId: null, ...patch,
});
const summaryFor = (id, name, patch = {}) => ({
  student: { id, name, grade: '중2', school: '테스트중', status: 'active', is_test_data: false, registered_on: '2026-03-02' },
  guardian: { name: '어머니', phone: '010-1111-2222' },
  account: { linked: false, suspended: false },
  enrollments_total: 2,
  active_enrollments_total: 1,
  enrollments: [
    { id: 'e2', status: 'active', enrolled_on: '2026-01-05', ended_on: null, course: { name: '중2 심화' }, class_group: { name: 'A반' },
      schedules: [
        { schedule_id: 's1', iso_weekday: 3, local_start_time: '16:00', duration_minutes: 90, active: true, effective_from: '2026-01-01', effective_to: null },
        { schedule_id: 's2', iso_weekday: 5, local_start_time: '18:30', duration_minutes: 90, active: true, effective_from: '2026-01-01', effective_to: null },
        { schedule_id: 's3', iso_weekday: 1, local_start_time: '19:00', duration_minutes: 60, active: false, effective_from: '2026-01-01', effective_to: null },
      ] },
  ],
  counts: { attendance: 23, sessions: 0, plans: 0, enrollments: 2, assignments: null, submissions: null, questions: null, admissions: 1, admission_events: 2, messages: 1 },
  current: { next_class: null, planned_makeups: 1, open_questions: null, redo_pending: null, failed_messages: 0 },
  sources: { scores: 'not_connected', payments: 'not_connected' },
  ...patch,
});
const attendanceItem = (n) => ({ id: `att-${n}`, scheduled_at: `2026-11-${String(28 - n).padStart(2, '0')}T07:00:00Z`, status: 'absent', has_absence_reason: true, makeup: { status: 'planned', method: 'in_person', scheduled_at: '2026-12-01T07:00:00Z' } });
const servePages = (items, total = items.length) => ({ p_before_id = null, p_limit = 20 }) => {
  const startAt = p_before_id ? items.findIndex((i) => i.id === p_before_id) + 1 : 0;
  const slice = items.slice(startAt, startAt + p_limit);
  const hasMore = startAt + slice.length < items.length;
  return { data: { available: true, total, limit: p_limit, items: slice, has_more: hasMore, next_cursor: hasMore ? { before_at: slice.at(-1).scheduled_at, before_id: slice.at(-1).id } : null } };
};
const ATT = Array.from({ length: 23 }, (_, i) => attendanceItem(i));
const ENROLLMENTS = [
  { id: 'e2', status: 'active', enrolled_on: '2026-01-05', ended_on: null, scheduled_at: '2026-01-05T00:00:00Z', course: { name: '중2 심화' }, class_group: { name: 'A반' },
    schedules: [{ schedule_id: 's1', iso_weekday: 3, local_start_time: '16:00', duration_minutes: 90, active: true }] },
  { id: 'e1', status: 'completed', enrolled_on: '2025-03-01', ended_on: '2025-12-31', scheduled_at: '2025-03-01T00:00:00Z', course: { name: '중1 기본' }, class_group: { name: '기본반' }, schedules: [] },
];
const unlinked = (section) => ({ data: { section, available: false, reason: 'account_not_linked', total: null, items: [], has_more: false, next_cursor: null } });

function setup({ summary, history, students = [student(SA, '가학생'), student(SB, '나학생')] } = {}) {
  const d = new JSDOM(`<main>${sectionHtml}</main>`).window.document;
  const calls = [];
  const client = { rpc: vi.fn(async (fn, args) => {
    calls.push([fn, args]);
    const handler = fn === 'admin_student_360' ? summary : history;
    const r = typeof handler === 'function' ? await handler(args) : handler;
    if (r instanceof Error) throw r;
    return r;
  }) };
  const detail = bindStudent360(d, { repository: createStudent360Repository(client) });
  const repository = { list: vi.fn(async () => students), create: vi.fn(), update: vi.fn(async () => {}) };
  const registry = bindStudentRegistry(d, TEST_STUDENTS, { repository, detailView: detail });
  return { d, client, calls, detail, registry, repository };
}
const defaults = {
  summary: ({ p_student_id }) => ({ data: summaryFor(p_student_id, p_student_id === SA ? '가학생' : '나학생') }),
  history: (args) => {
    if (args.p_section === 'attendance') return servePages(ATT)(args);
    if (args.p_section === 'enrollments') return servePages(ENROLLMENTS)(args);
    if (args.p_section === 'assignments' || args.p_section === 'questions') return unlinked(args.p_section);
    if (args.p_section === 'messages') return { data: { available: true, total: 2, limit: 20, has_more: false, next_cursor: null, items: [
      { id: 'm2', message_type: 'daily_report', status: 'draft', dry_run: false, provider: null, attempts: 0, created_at: '2026-11-20T01:00:00Z', rendered_body: 'REPORT-BODY-CANARY' },
      { id: 'm1', message_type: 'absent', status: 'sent', dry_run: true, provider: 'dry_run', attempts: 1, created_at: '2026-11-20T00:00:00Z' },
    ] } };
    return { data: { available: true, total: 0, limit: 20, items: [], has_more: false, next_cursor: null } };
  },
};
const clickDetail = async (ctx, id) => { ctx.d.querySelector(`#studentRegistryRows button[data-student-id="${id}"]`).click(); await flush(); };
const section = (d, name) => d.querySelector(`#student360 details[data-section="${name}"]`);
const openSection = async (d, name) => { const el = section(d, name); el.open = true; el.dispatchEvent(new d.defaultView.Event('toggle')); await flush(); return el; };
const text = (d, id) => d.getElementById(id).textContent;
const historyCalls = (calls, s) => calls.filter(([fn, a]) => fn === 'admin_student_360_history' && a.p_section === s);

describe('student 360 domain', () => {
  it('treats only the exact missing 360 RPC as old-DB fallback', () => {
    expect(isStudent360BackendMissing({ code: 'PGRST202', message: 'Could not find the function public.admin_student_360(p_student_id) in the schema cache' })).toBe(true);
    expect(isStudent360BackendMissing({ code: 'PGRST202', message: 'Could not find the function public.admin_student_360_history(p_before_at, p_before_id, p_limit, p_section, p_student_id) in the schema cache' })).toBe(true);
    expect(isStudent360BackendMissing({ code: '42883', message: 'function public.admin_student_360(uuid) does not exist' })).toBe(true);
    expect(isStudent360BackendMissing({ code: 'PGRST202', message: 'Could not find the function public.admin_student_360x(p_student_id)' })).toBe(false);
    // `$` is a legal PostgreSQL identifier character: these are different functions.
    for (const near of ['public.admin_student_360$archive(p_student_id)', 'public.admin_student_360_history$v2(p_section)', 'public.admin_student_360$(x)',
      'public.admin_student_360_historyx(p_section)', 'public.admin_student_360_histor(p_section)', 'public.xadmin_student_360(p_student_id)',
      'private.admin_student_360(p_student_id)', 'public.admin_student_3600(p_student_id)', 'public.Admin_student_360(p_student_id)']) {
      expect(isStudent360BackendMissing({ code: 'PGRST202', message: `Could not find the function ${near} in the schema cache` }), near).toBe(false);
      expect(isStudent360BackendMissing({ code: '42883', message: `function ${near.replace(/\(.*/, '(uuid)')} does not exist` }), near).toBe(false);
    }
    expect(isStudent360BackendMissing({ code: '42883', message: 'function public.admin_student_360_history(uuid, text, timestamp with time zone, text, integer) does not exist' })).toBe(true);
    expect(isStudent360BackendMissing({ code: 'PGRST203', message: 'Could not choose the best candidate function public.admin_student_360(p_student_id)' })).toBe(false);
    expect(isStudent360BackendMissing({ code: '42P01', message: 'relation public.admin_student_360 does not exist' })).toBe(false);
    expect(isStudent360BackendMissing({ code: 'PGRST202', message: 'Could not find the function public.admin_admission_detail(p_inquiry_id)' })).toBe(false);
    expect(isStudent360BackendMissing({ code: '42501', message: 'admin required' })).toBe(false);
    expect(isStudent360BackendMissing(new TypeError('Failed to fetch'))).toBe(false);
    expect(isStudent360BackendMissing(null)).toBe(false);
  });

  it('describes each section item in Korean operational copy without free text', () => {
    expect(STUDENT_360_SECTIONS.map((s) => s.key)).toEqual(['attendance', 'sessions', 'plans', 'enrollments', 'assignments', 'submissions', 'questions', 'admissions', 'admission_events', 'messages']);
    expect(describeHistoryItem('attendance', attendanceItem(0)).title).toContain('결석');
    expect(describeHistoryItem('attendance', attendanceItem(0)).meta.join(' ')).toContain('보강 예정');
    const msg = describeHistoryItem('messages', { message_type: 'absent', status: 'sent', dry_run: true, provider: 'dry_run', created_at: '2026-11-20T00:00:00Z' });
    expect(msg.title).toContain('결석');
    expect(msg.badges).toContain('dry-run · 실제 발송 아님');
    const report = describeHistoryItem('messages', { message_type: 'daily_report', status: 'queued', dry_run: true, created_at: '2026-11-20T00:00:00Z', rendered_body: 'BODY-LEAK' });
    expect(report.title).toContain('데일리 리포트');
    expect(report.badges).toContain('dry-run · 실제 발송 아님');
    expect(JSON.stringify(report)).not.toContain('BODY-LEAK');
    expect(describeHistoryItem('assignments', { title: '쎈 3단원', attempts: 2, latest: { attempt_no: 2, status: 'needs_revision' }, redo_required: 3 }).meta.join(' ')).toContain('재풀이 필요 3문항');
    const adm = describeHistoryItem('admissions', { source: 'web_form', state: 'enrolled', created_at: '2026-11-01T00:00:00Z', history_total: 3 });
    expect(adm.meta.join(' ')).toContain('홈페이지 상담 신청');
    expect(adm.meta.join(' ')).toContain('상태 변경 3건');
    const ev = describeHistoryItem('admission_events', { id: '9', inquiry_source: 'web_form', action: 'UPDATE', from_state: 'decision_pending', to_state: 'enrolled', actor_kind: 'admin', occurred_at: '2026-11-01T00:00:00Z' });
    expect(ev.title).toContain('등록');
    expect(ev.meta.join(' ')).toContain('관리자');
    const sub = describeHistoryItem('submissions', { assignment_title: '쎈 3단원', attempt_no: 2, status: 'needs_revision', submitted_at: '2026-11-01T00:00:00Z', reviewed_at: '2026-11-02T00:00:00Z', has_feedback: true, redo_required: 2 });
    expect(sub.title).toContain('쎈 3단원 · 2차 제출');
    expect(sub.meta.join(' ')).toContain('재풀이 필요');
    expect(sub.meta.join(' ')).toContain('재풀이 필요 2문항');
    const enr = describeHistoryItem('enrollments', ENROLLMENTS[1]);
    expect(enr.title).toBe('중1 기본 · 기본반');
    expect(enr.meta.join(' ')).toContain('수강 종료');
    // Session rows show only enumerated states; free-text fields are ignored even if present.
    const ses = describeHistoryItem('sessions', { lesson_date: '2026-11-01', homework_status: 'partial', first_focus: 'concept',
      checkout: { goal_status: 'partial', redo_result: 'needs_help', next_problem_refs: 'LEAK1' }, problem_refs: 'LEAK2',
      intervention: { blocked_type: 'concept', redo_result: 'needs_help', actual_progress: 'LEAK3', next_first_action: 'LEAK4', confirmed_homework: 'LEAK5', blocked_note: 'LEAK6' } });
    expect(JSON.stringify(ses)).not.toMatch(/LEAK/);
    expect(ses.meta.join(' ')).toContain('개념에서 막힘');
    expect(ses.meta.join(' ')).not.toMatch(/재풀이 성공|재풀이 도움 필요|재풀이 없음|재풀이 확인 안 함/);
  });
});

describe('student 360 repository', () => {
  it('calls the bounded admin RPCs and refuses a malformed student id without a request', async () => {
    const client = { rpc: vi.fn(async () => ({ data: { ok: true } })) };
    const repo = createStudent360Repository(client);
    await repo.summary(SA);
    await repo.history(SA, 'attendance', { before_at: '2026-11-01T00:00:00Z', before_id: 'x' }, 20);
    await repo.history(SA, 'messages');
    await repo.history(SA, 'admission_events', { before_at: '2026-11-01T00:00:00Z', before_id: '123' }, 20);
    expect(client.rpc.mock.calls).toEqual([
      ['admin_student_360', { p_student_id: SA }],
      ['admin_student_360_history', { p_student_id: SA, p_section: 'attendance', p_before_at: '2026-11-01T00:00:00Z', p_before_id: 'x', p_limit: 20 }],
      ['admin_student_360_history', { p_student_id: SA, p_section: 'messages', p_before_at: null, p_before_id: null, p_limit: 20 }],
      ['admin_student_360_history', { p_student_id: SA, p_section: 'admission_events', p_before_at: '2026-11-01T00:00:00Z', p_before_id: '123', p_limit: 20 }],
    ]);
    await expect(repo.summary('test-student-1')).rejects.toThrow(/학생 ID/);
    await expect(repo.history(SA, 'grades')).rejects.toThrow(/구간/);
    expect(client.rpc).toHaveBeenCalledTimes(4);
    const failing = createStudent360Repository({ rpc: async () => ({ error: { code: '42501', message: 'admin required' } }) });
    await expect(failing.summary(SA)).rejects.toMatchObject({ code: '42501' });
  });
});

describe('student 360 detail in 학생 관리', () => {
  it('opens from the existing 상세 action with current info first and the edit form as a collapsed secondary panel', async () => {
    const ctx = setup(defaults);
    await ctx.registry.loadRemote();
    await clickDetail(ctx, SA);
    const { d } = ctx;
    expect(ctx.calls[0]).toEqual(['admin_student_360', { p_student_id: SA }]);
    const current = text(d, 'student360Current');
    expect(current).toContain('가학생');
    expect(current).toContain('어머니');
    expect(current).toContain('계정 미연결');
    expect(current).toContain('보강 예정 1건');
    const enroll = text(d, 'student360Enrollments');
    expect(enroll).toContain('중2 심화 · A반');
    expect(enroll).toContain('수 16:00 (90분)');
    expect(enroll).toContain('금 18:30 (90분)');
    expect(enroll).toContain('운영 종료');
    expect(enroll).not.toContain('중1 기본');
    expect(enroll).toContain('전체 수강 이력 2건');
    expect(section(d, 'enrollments').querySelector('summary').textContent).toContain('2건');
    expect(text(d, 'student360Sources')).toMatch(/성적.*연결된 원본 없음/);
    expect(text(d, 'student360Sources')).toMatch(/수납.*연결된 원본 없음/);
    // Existing edit form is preserved and still populated, but collapsed below the 360 view.
    const panel = d.getElementById('studentRegistryEditPanel');
    expect(panel.tagName).toBe('DETAILS');
    expect(panel.open).toBe(false);
    expect(panel.contains(d.getElementById('studentRegistryForm'))).toBe(true);
    expect(d.getElementById('studentRegistryForm').elements.namedItem('name').value).toBe('가학생');
    expect(d.getElementById('student360').compareDocumentPosition(panel) & d.defaultView.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // No history is fetched until a section is opened, and no internal memo is shown.
    expect(ctx.calls.filter(([fn]) => fn === 'admin_student_360_history')).toEqual([]);
    expect(text(d, 'student360')).not.toContain('내부메모');
  });

  it('keeps long history collapsed, loads a section on demand and pages it with 더 보기', async () => {
    const ctx = setup(defaults);
    await ctx.registry.loadRemote();
    await clickDetail(ctx, SA);
    const { d } = ctx;
    for (const s of STUDENT_360_SECTIONS) expect(section(d, s.key).open, s.key).toBe(false);
    expect(section(d, 'attendance').querySelector('summary').textContent).toContain('23건');
    const el = await openSection(d, 'attendance');
    expect(el.querySelectorAll('[data-role=list] > li')).toHaveLength(20);
    const more = el.querySelector('[data-role=more]');
    expect(more.hidden).toBe(false);
    expect(more.getAttribute('aria-controls')).toBe(el.querySelector('[data-role=list]').id);
    expect(el.querySelector('[data-role=state]').textContent).toContain('20 / 23건');
    more.click();
    await flush();
    expect(el.querySelectorAll('[data-role=list] > li')).toHaveLength(23);
    expect(more.hidden).toBe(true);
    expect(el.querySelector('[data-role=state]').textContent).toContain('23 / 23건');
    expect(historyCalls(ctx.calls, 'attendance').map(([, a]) => a.p_before_id)).toEqual([null, 'att-19']);
    // Re-collapsing and reopening does not refetch.
    el.open = false; el.dispatchEvent(new d.defaultView.Event('toggle'));
    await openSection(d, 'attendance');
    expect(historyCalls(ctx.calls, 'attendance')).toHaveLength(2);
  });

  it('shows honest empty, unlinked-account and dry-run states and offers no send/approve controls', async () => {
    const ctx = setup(defaults);
    await ctx.registry.loadRemote();
    await clickDetail(ctx, SA);
    const { d } = ctx;
    expect((await openSection(d, 'sessions')).querySelector('[data-role=state]').textContent).toContain('기록 없음');
    const assignments = await openSection(d, 'assignments');
    expect(assignments.querySelector('[data-role=state]').textContent).toContain('로그인 계정이 연결되지 않아');
    expect(assignments.querySelector('[data-role=state]').textContent).toContain('이름·전화번호로 추정 연결하지 않습니다');
    const messages = await openSection(d, 'messages');
    expect(messages.textContent).toContain('dry-run · 실제 발송 아님');
    expect(messages.textContent).toContain('데일리 리포트');
    expect(messages.querySelectorAll('textarea, input')).toHaveLength(0);
    expect(d.querySelector('#student360 #dailyReportWorkbench, #student360 .session-pilot-report')).toBeNull();
    expect(messages.textContent).toContain('이 화면에서는 메시지를 만들거나 보내지 않습니다');
    // Explicit read-only copy, and the daily report row is a label only: no body, no create/edit/approve/send.
    expect(messages.querySelector('.student-360-note').textContent).toContain('읽기 전용');
    expect(messages.querySelector('.student-360-note').textContent).toContain('dry-run');
    const reportRow = [...messages.querySelectorAll('[data-role=list] > li')].find((li) => li.textContent.includes('데일리 리포트'));
    expect(reportRow).toBeTruthy();
    expect(messages.textContent).not.toContain('REPORT-BODY-CANARY');
    expect(reportRow.querySelectorAll('button, a, textarea, input, select')).toHaveLength(0);
    const sectionButtons = [...messages.querySelectorAll('button')].map((b) => b.textContent);
    expect(sectionButtons.filter((t) => /만들|편집|수정|승인|발송|발행|보내|전송/.test(t))).toEqual([]);
    const buttons = [...d.querySelectorAll('#student360 button')].map((b) => b.textContent);
    expect(buttons.some((t) => /발송|승인|보내기|전송/.test(t))).toBe(false);
  });

  it('ignores a stale summary or section response after another student is selected', async () => {
    const slow = deferred();
    const slowSection = deferred();
    const ctx = setup({
      summary: (args) => (args.p_student_id === SA ? slow.promise : defaults.summary(args)),
      history: (args) => (args.p_student_id === SA ? slowSection.promise : defaults.history(args)),
    });
    await ctx.registry.loadRemote();
    const { d } = ctx;
    ctx.d.querySelector(`#studentRegistryRows button[data-student-id="${SA}"]`).click();
    await flush();
    expect(text(d, 'student360Status')).toContain('불러오는 중');
    await clickDetail(ctx, SB);
    slow.resolve({ data: summaryFor(SA, '가학생') });
    await flush();
    expect(text(d, 'student360Current')).toContain('나학생');
    expect(text(d, 'student360Current')).not.toContain('가학생');
    expect(text(d, 'student360Status')).not.toContain('불러오는 중');
    // Section request for A in flight, then B selected: A rows never render into B's detail.
    const ctx2 = setup({ summary: defaults.summary, history: (args) => (args.p_student_id === SA ? slowSection.promise : defaults.history(args)) });
    await ctx2.registry.loadRemote();
    await clickDetail(ctx2, SA);
    section(ctx2.d, 'attendance').open = true;
    section(ctx2.d, 'attendance').dispatchEvent(new ctx2.d.defaultView.Event('toggle'));
    await flush();
    await clickDetail(ctx2, SB);
    slowSection.resolve(servePages(ATT)({ p_limit: 20 }));
    await flush();
    expect(section(ctx2.d, 'attendance').open).toBe(false);
    expect(section(ctx2.d, 'attendance').querySelectorAll('[data-role=list] > li')).toHaveLength(0);
    await openSection(ctx2.d, 'attendance');
    expect(historyCalls(ctx2.calls, 'attendance').at(-1)[1].p_student_id).toBe(SB);
  });

  it('falls back only for the exact missing RPC and surfaces permission/network errors', async () => {
    const missing = setup({ summary: { error: { code: 'PGRST202', message: 'Could not find the function public.admin_student_360(p_student_id) in the schema cache' } } });
    await missing.registry.loadRemote();
    await clickDetail(missing, SA);
    expect(text(missing.d, 'student360Status')).toContain('통합 상세는 서버 업데이트(migration) 적용 후 사용할 수 있습니다');
    expect(missing.d.getElementById('student360Sections').hidden).toBe(true);
    // The existing edit workflow still works on an old database.
    expect(missing.d.getElementById('studentRegistryForm').elements.namedItem('name').value).toBe('가학생');

    const denied = setup({ summary: { error: { code: '42501', message: 'admin required' } } });
    await denied.registry.loadRemote();
    await clickDetail(denied, SA);
    expect(text(denied.d, 'student360Status')).toContain('통합 상세를 불러오지 못했습니다: admin required');
    expect(text(denied.d, 'student360Status')).not.toContain('migration');
    expect(denied.d.getElementById('student360Retry').hidden).toBe(false);

    const offline = setup({ summary: () => new TypeError('Failed to fetch') });
    await offline.registry.loadRemote();
    await clickDetail(offline, SA);
    expect(text(offline.d, 'student360Status')).toContain('Failed to fetch');
  });

  it('keeps loaded rows when a later page or refresh fails and says so explicitly', async () => {
    let failMore = true;
    const ctx = setup({ ...defaults, history: (args) => (args.p_before_id && failMore ? { error: { code: '08006', message: 'connection lost' } } : defaults.history(args)) });
    await ctx.registry.loadRemote();
    await clickDetail(ctx, SA);
    const el = await openSection(ctx.d, 'attendance');
    el.querySelector('[data-role=more]').click();
    await flush();
    expect(el.querySelectorAll('[data-role=list] > li')).toHaveLength(20);
    expect(el.querySelector('[data-role=error]').textContent).toContain('추가 기록을 불러오지 못했습니다: connection lost');
    failMore = false;
    el.querySelector('[data-role=more]').click();
    await flush();
    expect(el.querySelectorAll('[data-role=list] > li')).toHaveLength(23);
    expect(el.querySelector('[data-role=error]').textContent).toBe('');

    // Summary refresh failure keeps the last view but marks it stale.
    ctx.client.rpc.mockImplementationOnce(async () => ({ error: { code: '08006', message: 'connection lost' } }));
    ctx.d.getElementById('student360Refresh').click();
    await flush();
    expect(text(ctx.d, 'student360Current')).toContain('가학생');
    expect(text(ctx.d, 'student360Status')).toContain('새로고침하지 못해 마지막으로 불러온 정보를 표시합니다');
  });

  it('resets the detail on filter change, on a saved edit and in TEST fixture mode', async () => {
    const ctx = setup(defaults);
    await ctx.registry.loadRemote();
    await clickDetail(ctx, SA);
    await openSection(ctx.d, 'attendance');
    expect(ctx.detail.state.studentId).toBe(SA);
    ctx.d.getElementById('studentRegistrySearch').value = '나학생';
    ctx.d.getElementById('studentRegistrySearch').dispatchEvent(new ctx.d.defaultView.Event('input'));
    expect(ctx.detail.state.studentId).toBeNull();
    expect(text(ctx.d, 'student360Current')).toBe('');
    expect(section(ctx.d, 'attendance').querySelectorAll('[data-role=list] > li')).toHaveLength(0);
    ctx.d.getElementById('studentRegistrySearch').value = '';
    ctx.d.getElementById('studentRegistrySearch').dispatchEvent(new ctx.d.defaultView.Event('input'));

    await clickDetail(ctx, SA);
    ctx.d.getElementById('studentRegistryForm').dispatchEvent(new ctx.d.defaultView.Event('submit', { cancelable: true }));
    await ctx.registry.whenIdle();
    await flush();
    expect(ctx.repository.update).toHaveBeenCalledTimes(1);
    expect(ctx.detail.state.studentId).toBeNull();

    // Create mode: the edit panel is open and the 360 view is hidden.
    ctx.d.getElementById('studentRegistryNewButton').click();
    expect(ctx.d.getElementById('studentRegistryEditPanel').open).toBe(true);
    expect(ctx.d.getElementById('student360').hidden).toBe(true);

    const fixture = setup(defaults);
    await clickDetail(fixture, 'test-student-1');
    expect(fixture.client.rpc).not.toHaveBeenCalled();
    expect(text(fixture.d, 'student360Status')).toContain('테스트 데이터 모드');
    expect(fixture.d.getElementById('student360Sections').hidden).toBe(true);
  });

  it('keeps the one-time attendance code outside the 360 view and clears it on student change', async () => {
    const d = new JSDOM(`<main>${sectionHtml}</main>`).window.document;
    const client = { rpc: vi.fn(async (fn, args) => (fn === 'admin_student_360' ? defaults.summary(args) : defaults.history(args))) };
    const detail = bindStudent360(d, { repository: createStudent360Repository(client) });
    // Phase F: the number on screen comes from the read-first current-number reader, never from issuance.
    const issueAttendanceCode = vi.fn(async () => ({ code: '482913', issue_kind: 'issued' }));
    const readAttendanceCode = vi.fn(async (id) => (id === SA ? { state: 'retrievable', code: '482913' } : { state: 'none' }));
    const registry = bindStudentRegistry(d, TEST_STUDENTS, {
      repository: { list: vi.fn(async () => [student(SA, '가학생'), student(SB, '나학생')]), create: vi.fn(), update: vi.fn() },
      issueAttendanceCode, readAttendanceCode, detailView: detail,
    });
    await registry.loadRemote();
    d.querySelector(`#studentRegistryRows button[data-student-id="${SA}"]`).click();
    await flush();
    await registry.whenIdle();
    expect(d.getElementById('studentRegistryCodeSecret').textContent).toContain('482913');
    expect(d.getElementById('student360').textContent).not.toContain('482913');
    expect(client.rpc.mock.calls.flat().map(String).join(' ')).not.toContain('482913');
    d.querySelector(`#studentRegistryRows button[data-student-id="${SB}"]`).click();
    expect(d.getElementById('studentRegistryCodeSecret').textContent).not.toContain('482913');
    await flush();
    expect(d.body.textContent).not.toContain('482913');
    expect(readAttendanceCode).toHaveBeenCalledWith(SA);
    expect(issueAttendanceCode).not.toHaveBeenCalled();
  });

  it('renders only the newest summary when the same student is refreshed repeatedly', async () => {
    // Old success arriving after a newer success.
    const queue = [];
    const ctx = setup({ ...defaults, summary: () => { const d = deferred(); queue.push(d); return d.promise; } });
    await ctx.registry.loadRemote();
    await clickDetail(ctx, SA);
    queue.shift().resolve({ data: summaryFor(SA, '가학생', { student: { id: SA, name: '가학생-v1', status: 'active' } }) });
    await flush();
    ctx.d.getElementById('student360Refresh').click();
    ctx.d.getElementById('student360Refresh').click();
    await flush();
    const [older, newer] = queue.splice(0, 2);
    newer.resolve({ data: summaryFor(SA, '가학생', { student: { id: SA, name: '가학생-v3', status: 'active' } }) });
    await flush();
    expect(text(ctx.d, 'student360Current')).toContain('가학생-v3');
    older.resolve({ data: summaryFor(SA, '가학생', { student: { id: SA, name: '가학생-v2', status: 'active' } }) });
    await flush();
    expect(text(ctx.d, 'student360Current')).toContain('가학생-v3');
    expect(text(ctx.d, 'student360Current')).not.toContain('가학생-v2');
    expect(text(ctx.d, 'student360Status')).toBe('');

    // Old failure arriving after a newer success.
    ctx.d.getElementById('student360Refresh').click();
    ctx.d.getElementById('student360Refresh').click();
    await flush();
    const [olderFail, newest] = queue.splice(0, 2);
    newest.resolve({ data: summaryFor(SA, '가학생', { student: { id: SA, name: '가학생-v5', status: 'active' } }) });
    await flush();
    olderFail.reject(new TypeError('Failed to fetch'));
    await flush();
    expect(text(ctx.d, 'student360Current')).toContain('가학생-v5');
    expect(text(ctx.d, 'student360Status')).toBe('');
    expect(ctx.d.getElementById('student360Retry').hidden).toBe(true);
  });

  it('discards an older section page when a refresh reloads the open section', async () => {
    const pending = [];
    const ctx = setup({ ...defaults, history: (args) => { const d = deferred(); pending.push([args, d]); return d.promise; } });
    await ctx.registry.loadRemote();
    await clickDetail(ctx, SA);
    const el = section(ctx.d, 'attendance');
    el.open = true; el.dispatchEvent(new ctx.d.defaultView.Event('toggle'));
    await flush();
    ctx.d.getElementById('student360Refresh').click();
    await flush();
    expect(pending).toHaveLength(2);
    const [[, first], [args2, second]] = pending;
    second.resolve(servePages(ATT.slice(0, 3))(args2));
    await flush();
    first.resolve(servePages(ATT)({ p_limit: 20 }));
    await flush();
    expect(el.querySelectorAll('[data-role=list] > li')).toHaveLength(3);
    expect(el.querySelector('[data-role=state]').textContent).toContain('3 / 3건');
  });

  it('pages every enrollment and every admission state event with 더 보기', async () => {
    const events = Array.from({ length: 57 }, (_, i) => ({ id: String(1000 - i), inquiry_id: 'i1', inquiry_source: 'web_form', action: 'UPDATE',
      from_state: 'new', to_state: 'contacted', actor_kind: 'admin', occurred_at: '2026-11-01T00:00:00Z', scheduled_at: '2026-11-01T00:00:00Z' }));
    const ctx = setup({ ...defaults, history: (args) => (args.p_section === 'admission_events' ? servePages(events)(args) : defaults.history(args)) });
    await ctx.registry.loadRemote();
    await clickDetail(ctx, SA);
    const enr = await openSection(ctx.d, 'enrollments');
    expect([...enr.querySelectorAll('[data-role=list] > li')].map((li) => li.dataset.id)).toEqual(['e2', 'e1']);
    expect(enr.textContent).toContain('중1 기본 · 기본반');
    const ev = await openSection(ctx.d, 'admission_events');
    const more = ev.querySelector('[data-role=more]');
    for (let i = 0; i < 2; i += 1) { more.click(); await flush(); }
    const ids = [...ev.querySelectorAll('[data-role=list] > li')].map((li) => li.dataset.id);
    expect(ids).toHaveLength(57);
    expect(new Set(ids).size).toBe(57);
    expect(more.hidden).toBe(true);
    expect(historyCalls(ctx.calls, 'admission_events').map(([, a]) => a.p_before_id)).toEqual([null, '981', '961']);
  });

  it('never renders free-text session, intervention or admission fields even if a response carries them', async () => {
    const SECRET = 'SECRET-FREE-TEXT';
    const leaky = {
      id: 'c1', lesson_date: '2026-11-01', submitted_at: '2026-11-01T07:00:00Z', homework_status: 'partial', first_focus: 'concept', caution: 'redo',
      problem_refs: SECRET, checkout: { goal_status: 'partial', redo_result: 'needs_help', next_problem_refs: SECRET },
      intervention: { blocked_type: 'concept', redo_result: 'needs_help', actual_progress: SECRET, next_first_action: SECRET, confirmed_homework: SECRET, blocked_note: SECRET },
      intervention_count: 2,
    };
    const ctx = setup({ ...defaults, history: (args) => {
      if (args.p_section === 'sessions') return { data: { available: true, total: 1, limit: 20, items: [leaky], has_more: false, next_cursor: null } };
      if (args.p_section === 'admissions') return { data: { available: true, total: 1, limit: 20, has_more: false, next_cursor: null,
        items: [{ id: 'a1', source: 'web_form', state: 'enrolled', created_at: '2026-11-01T00:00:00Z', note: SECRET, intake: { x: SECRET }, history: [{ to_state: SECRET }] }] } };
      return defaults.history(args);
    } });
    await ctx.registry.loadRemote();
    await clickDetail(ctx, SA);
    const ses = await openSection(ctx.d, 'sessions');
    await openSection(ctx.d, 'admissions');
    expect(ses.textContent).toContain('개념에서 막힘');
    expect(ctx.d.getElementById('student360').textContent).not.toContain(SECRET);
    expect(ctx.d.getElementById('student360').innerHTML).not.toContain(SECRET);
  });

  it('never renders a raw message failure_code; only a fixed Korean reason for allowlisted values', async () => {
    const LEAK = '010-9876-5432 홍길동 token=sk_live_SECRETKEY';
    const base = { message_type: 'absent', status: 'failed', dry_run: false, attempts: 2, created_at: '2026-11-20T00:00:00Z', failed_at: '2026-11-20T00:01:00Z' };
    // Pure describer: even an old/rogue payload carrying failure_code (or an unexpected reason) renders no raw text.
    const rogue = describeHistoryItem('messages', { ...base, failure_code: LEAK, failure_reason: LEAK });
    expect(JSON.stringify(rogue)).not.toContain('010-9876-5432');
    expect(JSON.stringify(rogue)).not.toContain('SECRETKEY');
    expect(rogue.meta).toContain('실패 사유: 기타');
    expect(describeHistoryItem('messages', { ...base, failure_reason: 'retry_exhausted' }).meta).toContain('실패 사유: 재시도 한도 초과');
    expect(describeHistoryItem('messages', { ...base, failure_reason: 'provider_failed' }).meta).toContain('실패 사유: 발송 업체 처리 실패');
    expect(describeHistoryItem('messages', { ...base, failure_reason: 'no_primary_guardian_phone' }).meta).toContain('실패 사유: 대표 보호자 연락처 없음');
    expect(describeHistoryItem('messages', { ...base, failure_reason: 'unknown' }).meta).toContain('실패 사유: 기타');
    expect(describeHistoryItem('messages', { ...base, status: 'sent', failure_reason: null }).meta.join(' ')).not.toContain('실패 사유');
    const ctx = setup({ ...defaults, history: (args) => {
      if (args.p_section === 'messages') return { data: { available: true, total: 2, limit: 20, has_more: false, next_cursor: null, items: [
        { id: 'm1', ...base, failure_code: LEAK, failure_reason: 'unknown' }, { id: 'm2', ...base, failure_code: LEAK, failure_reason: LEAK }] } };
      return defaults.history(args);
    } });
    await ctx.registry.loadRemote();
    await clickDetail(ctx, SA);
    const messages = await openSection(ctx.d, 'messages');
    expect(messages.textContent).toContain('실패 사유: 기타');
    const dom = ctx.d.getElementById('student360');
    for (const banned of ['010-9876-5432', '홍길동', 'SECRETKEY', 'token=', '실패 코드']) {
      expect(dom.textContent, banned).not.toContain(banned);
      expect(dom.innerHTML, banned).not.toContain(banned);
    }
  });

  it('ships accessible, responsive markup for the collapsible sections', () => {
    const d = new JSDOM(`<main>${sectionHtml}</main>`).window.document;
    expect(d.getElementById('student360Status').getAttribute('role')).toBe('status');
    expect(d.getElementById('student360Status').getAttribute('aria-live')).toBe('polite');
    for (const s of STUDENT_360_SECTIONS) {
      const el = section(d, s.key);
      expect(el, s.key).not.toBeNull();
      expect(el.open).toBe(false);
      expect(el.querySelector('summary').textContent).toContain(s.label);
      const list = el.querySelector('[data-role=list]');
      expect(list.id).toBe(`student360List-${s.key}`);
      const more = el.querySelector('button[data-role=more]');
      expect(more.getAttribute('type')).toBe('button');
      expect(more.getAttribute('aria-controls')).toBe(list.id);
    }
    expect(css).toMatch(/\.student-360-section/);
    // Every interactive target in the 360 view and the edit-panel summary is at least 44px tall.
    const css360 = css.slice(css.indexOf('/* 학생 360도 통합 상세'));
    expect(css360.length).toBeGreaterThan(100);
    expect(css360).not.toMatch(/min-height:\s*(?:[0-3]?\d|4[0-3])px/);
    for (const sel of ['.student-360-section>summary', '.student-360-section [data-role=more]', '.student-registry-edit-panel>summary', '.student-360 button']) {
      const rule = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].find(([, sels, body]) => sels.split(',').map((x) => x.trim()).includes(sel) && /min-height:\s*(\d+)px/.test(body));
      expect(rule, sel).toBeTruthy();
      expect(Number(rule[2].match(/min-height:\s*(\d+)px/)[1]), sel).toBeGreaterThanOrEqual(44);
    }
    expect(css).toMatch(/\.student-360-item p\{[^}]*overflow-wrap:anywhere/);
    expect(css).toMatch(/@media \(max-width:900px\)\{[^\n]*student-360/);
    expect(css).toMatch(/@media \(max-width:640px\)\{[^\n]*student-360/);
    expect(css).toMatch(/@media[^{]*max-width[^{]*\{[^}]*\.student-360/);
  });
});
