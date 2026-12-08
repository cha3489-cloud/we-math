import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindAdmissionsAdmin } from '../src/portal/admissions-admin.js';
import { activateAdminView } from '../src/portal/admin-shell.js';
import { REFRESH_FAILED_COPY } from '../src/portal/operations-dashboard.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const start = html.indexOf('<section id=admissionsSection');
const sectionHtml = html.slice(start, html.indexOf('<!-- /admissionsSection -->', start));
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

const option = (id, patch = {}) => {
  const slot = { schedule_id: id, class_group_id: 'g-' + id, class_group_name: 'A반', course_id: 'c-' + id, course_name: '중2 심화', iso_weekday: 3, local_start_time: '16:00', duration_minutes: 90, capacity: 3, enrolled: 1, remaining: 2, available: true, ...patch };
  return { group_slots: [{ iso_weekday: slot.iso_weekday, local_start_time: slot.local_start_time, effective_from: '2026-01-01', effective_to: null }], ...slot };
};
const item = (id, state, patch = {}) => ({ id, state, revision: 4, source: 'web_form', student_name: '학생' + id, grade: '중2', phone_last4: '5678', consult_at: null, first_choice: null, second_choice: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', ...patch });
const STATES = ['new', 'contacted', 'consult_scheduled', 'consulted', 'decision_pending', 'enrolled', 'closed'];
const OPEN = STATES.slice(0, 5);
// Server mirror: counts over every eligible inquiry; total/items/has_more for the requested filter
// ('' / null = open states), newest first, bounded pages.
const serveBoard = (rows) => ({ p_state = null, p_offset = 0, p_limit = 50 } = {}) => {
  const counts = Object.fromEntries(STATES.map((s) => [s, rows.filter((r) => r.state === s).length]));
  const matching = rows.filter((r) => (p_state ? r.state === p_state : OPEN.includes(r.state)));
  const items = matching.slice(p_offset, p_offset + p_limit);
  return { data: { counts, state: p_state, total: matching.length, offset: p_offset, limit: p_limit, has_more: p_offset + items.length < matching.length, items } };
};
const ITEMS = [item('n1', 'new'), item('c1', 'contacted'), item('d1', 'decision_pending', { first_choice: option('s1') }), item('x1', 'closed')];
const BOARD = serveBoard(ITEMS)().data;
const detailFor = (id, state, patch = {}) => ({
  inquiry: { id, state, revision: 4, source: 'web_form', student_name: '학생' + id, grade: '중2', guardian_name: '어머니', guardian_phone: '01012345678', note: '', consult_at: null,
    intake: { learningType: '대형학원', difficulties: ['개념 이해'], learningGoal: '개념 정리' }, first_choice_schedule_id: 's1', second_choice_schedule_id: null, ...patch.inquiry },
  choices: [{ priority: 1, ...option('s1') }],
  options: [option('s1'), option('s2', { iso_weekday: 5, local_start_time: '18:30', remaining: 0, enrolled: 3 })],
  phone_matches: [{ student_id: 'st-old', name: '형', grade: '고1', status: 'active' }],
  history: [{ action: 'INSERT', from_state: null, to_state: 'new', actor_kind: 'service', actor_name: null, occurred_at: '2026-12-01T00:00:00Z' }],
  ...patch.rest,
});

function setup(handlers = {}, { onCommitted = vi.fn(async () => {}) } = {}) {
  const d = new JSDOM(`<main>${sectionHtml}</main>`).window.document;
  const calls = [];
  const defaults = {
    admin_admissions_board: serveBoard(ITEMS),
    admin_admission_detail: ({ p_inquiry_id }) => ({ data: detailFor(p_inquiry_id, ITEMS.find((i) => i.id === p_inquiry_id)?.state || 'new') }),
    admin_transition_admission: () => ({ data: { state: 'contacted', revision: 5 } }),
    admin_set_admission_choices: () => ({ data: { revision: 5 } }),
    admin_convert_admission: () => ({ data: { result: 'converted', student_id: 'st-new', enrollment_id: 'en-new' } }),
    admin_create_admission_inquiry: () => ({ data: 'new-id' }),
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
  let n = 0;
  const admissions = bindAdmissionsAdmin(d, { client, onCommitted, newRequestId: () => `rid-${++n}`, today: () => '2026-12-05' });
  return { d, client, calls, admissions, onCommitted };
}
const listIds = (d) => [...d.querySelectorAll('#admissionsList > li')].map((li) => li.dataset.inquiryId);
const tile = (d, state) => d.querySelector(`#admissionsCounts [data-state="${state}"]`);
const open = async (ctx, id) => { ctx.d.querySelector(`#admissionsList > li[data-inquiry-id="${id}"] button`).click(); await flush(); };
const result = (d) => d.getElementById('admissionsResult').textContent;
const fnCalls = (calls, fn) => calls.filter(([name]) => name === fn);

describe('admin 입학관리 shell', () => {
  it('is a first-class admin view with its own navigation entry', () => {
    expect(html).toContain('data-admin-view=admissions');
    const d = new JSDOM(`<button data-admin-view=admissions></button><button data-admin-view=students></button><section id=admissionsSection hidden></section><section id=studentsSection></section><h1 id=adminViewTitle></h1>`).window.document;
    expect(activateAdminView(d, 'admissions')).toBe('admissions');
    expect(d.getElementById('admissionsSection').hidden).toBe(false);
    expect(d.getElementById('studentsSection').hidden).toBe(true);
    expect(d.getElementById('adminViewTitle').textContent).toBe('입학·상담');
    expect(sectionHtml).toContain('dry-run');
  });
});

describe('admin 입학관리 board', () => {
  it('shows counts and a list from the same board; every tile filters to exactly its count', async () => {
    const ctx = setup();
    await ctx.admissions.refresh();
    expect(listIds(ctx.d)).toEqual(['n1', 'c1', 'd1']);
    expect(tile(ctx.d, '').textContent).toContain('3');
    for (const state of ['', 'new', 'contacted', 'consult_scheduled', 'decision_pending', 'closed']) {
      tile(ctx.d, state).click();
      await flush();
      const count = Number(tile(ctx.d, state).querySelector('strong').textContent);
      expect(listIds(ctx.d)).toHaveLength(count);
      expect(tile(ctx.d, state).getAttribute('aria-pressed')).toBe('true');
    }
    tile(ctx.d, 'closed').click();
    await flush();
    expect(listIds(ctx.d)).toEqual(['x1']);
    const card = () => ctx.d.querySelector('#admissionsList > li');
    tile(ctx.d, 'decision_pending').click();
    await flush();
    expect(card().textContent).toContain('1순위 중2 심화 · A반 · 수 16:00 · 잔여 2/3석');
    expect(card().textContent).toContain('···5678');
  });

  it('renders remote text as text, never markup', async () => {
    const ctx = setup({ admin_admissions_board: serveBoard([item('evil', 'new', { student_name: '<img src=x onerror=alert(1)>' })]) });
    await ctx.admissions.refresh();
    expect(ctx.d.querySelector('#admissionsList img')).toBeNull();
    expect(ctx.d.querySelector('#admissionsList').textContent).toContain('<img');
  });

  it('shows the not-migrated notice only for the exact missing RPC', async () => {
    const missing = setup({ admin_admissions_board: () => ({ error: { code: 'PGRST202', message: 'Could not find the function public.admin_admissions_board without parameters in the schema cache' } }) });
    await missing.admissions.refresh();
    expect(missing.d.getElementById('admissionsBackendNotice').hidden).toBe(false);
    expect(missing.d.getElementById('admissionsError').textContent).toBe('');
    expect(missing.d.getElementById('admissionsNewSubmit').disabled).toBe(true);

    for (const error of [{ code: '42501', message: 'permission denied for function admin_admissions_board' }, { message: 'Failed to fetch' }, { code: 'PGRST202', message: 'Could not find the function public.admin_admissions_board_v2' }]) {
      const ctx = setup({ admin_admissions_board: () => ({ error }) });
      await ctx.admissions.refresh();
      expect(ctx.d.getElementById('admissionsBackendNotice').hidden).toBe(true);
      expect(ctx.d.getElementById('admissionsError').textContent).toContain('입학관리 정보를 불러오지 못했습니다');
      expect(ctx.d.getElementById('admissionsError').textContent).toContain(error.message);
    }
  });

  it('applies only the latest refresh', async () => {
    const slow = deferred();
    const ctx = setup({ admin_admissions_board: [() => slow.promise, serveBoard([ITEMS[0]])] });
    const first = ctx.admissions.refresh();
    await ctx.admissions.refresh();
    slow.resolve({ data: BOARD });
    await first;
    expect(listIds(ctx.d)).toEqual(['n1']);
  });
});

describe('admin 입학관리 server-side filter and pagination', () => {
  // 530 mixed-state inquiries; the oldest open ones sit far beyond the first page.
  const many = Array.from({ length: 530 }, (_, n) => item('q' + n, ['new', 'contacted', 'consult_scheduled', 'consulted', 'decision_pending', 'enrolled', 'closed'][n % 7]));
  const boardCalls = (ctx) => fnCalls(ctx.calls, 'admin_admissions_board').map(([, args]) => args);
  const more = (d) => d.getElementById('admissionsMore');
  async function loadEverything(ctx) {
    while (!more(ctx.d).hidden) { more(ctx.d).click(); await flush(); }
  }

  it('asks the server for one bounded page of the selected filter; the default view is open states', async () => {
    const ctx = setup({ admin_admissions_board: serveBoard(many) });
    await ctx.admissions.refresh();
    expect(boardCalls(ctx)).toEqual([{ p_state: null, p_offset: 0, p_limit: 50 }]);
    expect(listIds(ctx.d)).toHaveLength(50);
    expect(more(ctx.d).hidden).toBe(false);
    tile(ctx.d, 'closed').click();
    await flush();
    expect(boardCalls(ctx).at(-1)).toEqual({ p_state: 'closed', p_offset: 0, p_limit: 50 });
    expect(listIds(ctx.d).every((id) => many.find((i) => i.id === id).state === 'closed')).toBe(true);
  });

  it('every tile count equals the fully paged server list for that filter, and old open inquiries are reachable', async () => {
    const ctx = setup({ admin_admissions_board: serveBoard(many) });
    await ctx.admissions.refresh();
    for (const state of ['', ...STATES]) {
      tile(ctx.d, state).click();
      await flush();
      await loadEverything(ctx);
      const count = Number(tile(ctx.d, state).querySelector('strong').textContent);
      const ids = listIds(ctx.d);
      expect(ids).toHaveLength(count);
      expect(new Set(ids).size).toBe(count);
      expect(more(ctx.d).hidden).toBe(true);
    }
    tile(ctx.d, '').click();
    await flush();
    await loadEverything(ctx);
    const oldestOpen = [...many].reverse().find((i) => OPEN.includes(i.state)).id;
    expect(listIds(ctx.d)).toContain(oldestOpen);
    expect(boardCalls(ctx).every((a) => a.p_limit <= 100)).toBe(true);
  });

  it('더 보기 appends the next page at the loaded offset', async () => {
    const ctx = setup({ admin_admissions_board: serveBoard(many) });
    await ctx.admissions.refresh();
    const firstPage = listIds(ctx.d);
    more(ctx.d).click();
    await flush();
    expect(boardCalls(ctx).at(-1)).toEqual({ p_state: null, p_offset: 50, p_limit: 50 });
    expect(listIds(ctx.d).slice(0, 50)).toEqual(firstPage);
    expect(listIds(ctx.d)).toHaveLength(100);
    expect(ctx.d.getElementById('admissionsPageInfo').textContent).toContain('100');
  });

  it('resets pagination on filter change and after a mutation', async () => {
    const ctx = setup({ admin_admissions_board: serveBoard(many) });
    await ctx.admissions.refresh();
    more(ctx.d).click();
    await flush();
    expect(listIds(ctx.d)).toHaveLength(100);
    tile(ctx.d, '').click();
    await flush();
    expect(boardCalls(ctx).at(-1)).toMatchObject({ p_offset: 0 });
    expect(listIds(ctx.d)).toHaveLength(50);
    more(ctx.d).click();
    await flush();
    await open(ctx, 'q0');
    ctx.d.querySelector('#admissionsStateActions button[data-to="contacted"]').click();
    await flush();
    expect(boardCalls(ctx).at(-1)).toEqual({ p_state: null, p_offset: 0, p_limit: 50 });
    expect(listIds(ctx.d)).toHaveLength(50);
  });

  it('drops a stale 더 보기 page that resolves after the filter changed', async () => {
    const slow = deferred();
    const serve = serveBoard(many);
    let held = false;
    const ctx = setup({ admin_admissions_board: (args) => {
      if (args.p_offset === 50 && !held) { held = true; return slow.promise; }
      return serve(args);
    } });
    await ctx.admissions.refresh();
    more(ctx.d).click();
    tile(ctx.d, 'closed').click();
    await flush();
    slow.resolve(serve({ p_state: null, p_offset: 50, p_limit: 50 }));
    await flush();
    expect(listIds(ctx.d).every((id) => many.find((i) => i.id === id).state === 'closed')).toBe(true);
  });
});

describe('admin 입학관리 detail and actions', () => {
  it('opens a detail with intake, state actions, schedule choices and history', async () => {
    const ctx = setup();
    await ctx.admissions.refresh();
    await open(ctx, 'n1');
    const detail = ctx.d.getElementById('admissionsDetail');
    expect(detail.hidden).toBe(false);
    expect(ctx.d.getElementById('admissionsDetailTitle').textContent).toBe('학생n1 · 신규 접수');
    expect(detail.textContent).toContain('01012345678');
    expect(detail.textContent).toContain('개념 이해');
    expect([...ctx.d.querySelectorAll('#admissionsStateActions button')].map((b) => b.textContent)).toEqual(['연락 완료', '상담 예약', '종료']);
    const options = [...ctx.d.querySelectorAll('#admissionsChoice1 option')].map((o) => o.textContent);
    expect(options).toEqual(['선택 안 함', '중2 심화 · A반 · 수 16:00 · 잔여 2/3석', '중2 심화 · A반 · 금 18:30 · 마감(0/3석)']);
    expect(ctx.d.getElementById('admissionsChoice1').value).toBe('s1');
    expect(ctx.d.getElementById('admissionsConvert').hidden).toBe(true);
    expect(ctx.d.getElementById('admissionsHistory').textContent).toContain('신규 접수');
  });

  it('changes state with the current revision and refreshes board and detail', async () => {
    const ctx = setup();
    await ctx.admissions.refresh();
    await open(ctx, 'n1');
    const before = ctx.calls.length;
    ctx.d.querySelector('#admissionsStateActions button[data-to="contacted"]').click();
    await flush();
    expect(fnCalls(ctx.calls, 'admin_transition_admission').at(-1)[1]).toEqual({ p_inquiry_id: 'n1', p_expected_revision: 4, p_to_state: 'contacted', p_consult_at: null, p_note: null });
    const after = ctx.calls.slice(before).map(([fn]) => fn);
    expect(after).toEqual(['admin_transition_admission', 'admin_admissions_board', 'admin_admission_detail']);
    expect(result(ctx.d)).toBe('연락 완료(으)로 변경했습니다.');
  });

  it('requires a KST consult time before scheduling a consultation', async () => {
    const ctx = setup();
    await ctx.admissions.refresh();
    await open(ctx, 'n1');
    ctx.d.querySelector('#admissionsStateActions button[data-to="consult_scheduled"]').click();
    await flush();
    expect(fnCalls(ctx.calls, 'admin_transition_admission')).toHaveLength(0);
    expect(result(ctx.d)).toBe('상담 일시를 입력해 주세요.');
    ctx.d.getElementById('admissionsConsultAt').value = '2026-12-10T16:00';
    ctx.d.querySelector('#admissionsStateActions button[data-to="consult_scheduled"]').click();
    await flush();
    expect(fnCalls(ctx.calls, 'admin_transition_admission')[0][1]).toMatchObject({ p_to_state: 'consult_scheduled', p_consult_at: '2026-12-10T16:00:00+09:00' });
  });

  it('rejects identical choices locally and saves valid 1st/2nd choices', async () => {
    const ctx = setup();
    await ctx.admissions.refresh();
    await open(ctx, 'n1');
    ctx.d.getElementById('admissionsChoice1').value = 's1';
    ctx.d.getElementById('admissionsChoice2').value = 's1';
    ctx.d.getElementById('admissionsChoicesForm').dispatchEvent(new ctx.d.defaultView.Event('submit', { cancelable: true }));
    await flush();
    expect(fnCalls(ctx.calls, 'admin_set_admission_choices')).toHaveLength(0);
    expect(result(ctx.d)).toBe('1순위와 2순위는 서로 다른 시간표여야 합니다.');
    ctx.d.getElementById('admissionsChoice2').value = 's2';
    ctx.d.getElementById('admissionsChoicesForm').dispatchEvent(new ctx.d.defaultView.Event('submit', { cancelable: true }));
    await flush();
    expect(fnCalls(ctx.calls, 'admin_set_admission_choices')[0][1]).toEqual({ p_inquiry_id: 'n1', p_expected_revision: 4, p_first_schedule_id: 's1', p_second_schedule_id: 's2' });
    expect(result(ctx.d)).toBe('희망 시간표를 저장했습니다.');
  });

  it('shows the server error and keeps the screen when a mutation fails', async () => {
    const ctx = setup({ admin_set_admission_choices: () => ({ error: { code: '22023', message: 'identical schedule choices' } }) });
    await ctx.admissions.refresh();
    await open(ctx, 'n1');
    ctx.d.getElementById('admissionsChoice2').value = 's2';
    ctx.d.getElementById('admissionsChoicesForm').dispatchEvent(new ctx.d.defaultView.Event('submit', { cancelable: true }));
    await flush();
    expect(result(ctx.d)).toBe('1순위와 2순위는 서로 다른 시간표여야 합니다.');
    expect(fnCalls(ctx.calls, 'admin_admissions_board')).toHaveLength(1);
  });
});

describe('admin 입학관리 final enrollment confirmation', () => {
  it('requires an explicit review step, defaults to a new student and never auto-links a phone match', async () => {
    const ctx = setup();
    await ctx.admissions.refresh();
    await open(ctx, 'd1');
    expect(ctx.d.getElementById('admissionsConvert').hidden).toBe(false);
    const link = ctx.d.getElementById('admissionsLinkStudent');
    expect([...link.options].map((o) => [o.value, o.textContent])).toEqual([['', '새 학생으로 등록'], ['st-old', '기존 학생 연결: 형 (고1 · 재원)']]);
    expect(link.value).toBe('');
    expect(ctx.d.getElementById('admissionsEnrolledOn').value).toBe('2026-12-05');
    ctx.d.getElementById('admissionsConvertReview').click();
    await flush();
    expect(fnCalls(ctx.calls, 'admin_convert_admission')).toHaveLength(0);
    const summary = ctx.d.getElementById('admissionsConvertSummary');
    expect(summary.hidden).toBe(false);
    expect(summary.textContent).toContain('학생d1');
    expect(summary.textContent).toContain('새 학생으로 등록');
    expect(summary.textContent).toContain('1순위 중2 심화 · A반 · 수 16:00 · 잔여 2/3석');
    expect(summary.textContent).toContain('2026-12-05');
    ctx.d.getElementById('admissionsConvertConfirm').click();
    await flush();
    expect(fnCalls(ctx.calls, 'admin_convert_admission')[0][1]).toEqual({ p_inquiry_id: 'd1', p_expected_revision: 4, p_priority: 1, p_existing_student_id: null, p_enrolled_on: '2026-12-05' });
    expect(ctx.onCommitted).toHaveBeenCalledTimes(1);
    expect(result(ctx.d)).toBe('등록 전환을 완료했습니다. 학생 관리 명단에 반영했습니다.');
  });

  it('links an existing student only when the admin chooses it', async () => {
    const ctx = setup();
    await ctx.admissions.refresh();
    await open(ctx, 'd1');
    ctx.d.getElementById('admissionsLinkStudent').value = 'st-old';
    ctx.d.getElementById('admissionsConvertReview').click();
    await flush();
    expect(ctx.d.getElementById('admissionsConvertSummary').textContent).toContain('기존 학생 연결: 형');
    ctx.d.getElementById('admissionsConvertConfirm').click();
    await flush();
    expect(fnCalls(ctx.calls, 'admin_convert_admission')[0][1].p_existing_student_id).toBe('st-old');
  });

  it('says the enrollment completed when only the post-commit refresh fails', async () => {
    for (const handlers of [
      { admin_admissions_board: [() => ({ data: BOARD }), () => ({ error: { message: 'Failed to fetch' } })] },
      {},
    ]) {
      const onCommitted = Object.keys(handlers).length ? vi.fn(async () => {}) : vi.fn(async () => { throw new Error('registry down'); });
      const ctx = setup(handlers, { onCommitted });
      await ctx.admissions.refresh();
      await open(ctx, 'd1');
      ctx.d.getElementById('admissionsConvertReview').click();
      await flush();
      ctx.d.getElementById('admissionsConvertConfirm').click();
      await flush();
      expect(result(ctx.d)).toBe(REFRESH_FAILED_COPY);
      expect(result(ctx.d)).toContain('완료');
    }
  });

  it('shows a capacity conflict without claiming success', async () => {
    const ctx = setup({ admin_convert_admission: () => ({ error: { code: 'P0001', message: 'no seats remaining' } }) });
    await ctx.admissions.refresh();
    await open(ctx, 'd1');
    ctx.d.getElementById('admissionsConvertReview').click();
    await flush();
    ctx.d.getElementById('admissionsConvertConfirm').click();
    await flush();
    expect(result(ctx.d)).toBe('선택한 시간표에 남은 자리가 없습니다. 다른 순위나 시간표를 선택해 주세요.');
    expect(ctx.onCommitted).not.toHaveBeenCalled();
    expect(ctx.d.getElementById('admissionsConvertConfirm').disabled).toBe(false);
  });
});

describe('admin 입학관리 manual inquiry', () => {
  it('creates an inquiry idempotently, reusing the request id until it succeeds', async () => {
    const ctx = setup({ admin_create_admission_inquiry: [() => ({ error: { message: 'Failed to fetch' } }), () => ({ data: 'new-id' })] });
    await ctx.admissions.refresh();
    ctx.d.getElementById('admissionsNewName').value = ' 새학생 ';
    ctx.d.getElementById('admissionsNewGrade').value = '중1';
    ctx.d.getElementById('admissionsNewGuardian').value = '아버지';
    ctx.d.getElementById('admissionsNewPhone').value = '010-2222-3333';
    const submit = () => ctx.d.getElementById('admissionsNewForm').dispatchEvent(new ctx.d.defaultView.Event('submit', { cancelable: true }));
    submit();
    await flush();
    expect(result(ctx.d)).toBe('Failed to fetch');
    submit();
    await flush();
    const creates = fnCalls(ctx.calls, 'admin_create_admission_inquiry');
    expect(creates.map(([, a]) => a.p_request_id)).toEqual(['rid-1', 'rid-1']);
    expect(creates[1][1]).toEqual({ p_request_id: 'rid-1', p_student_name: '새학생', p_grade: '중1', p_guardian_name: '아버지', p_guardian_phone: '010-2222-3333', p_note: '' });
    expect(result(ctx.d)).toBe('상담 접수를 등록했습니다.');
    expect(ctx.d.getElementById('admissionsNewName').value).toBe('');
  });
});

describe('admin 입학관리 wiring and layout', () => {
  const admin = readFileSync(resolve(root, 'src/portal/admin.js'), 'utf8');
  const css = readFileSync(resolve(root, 'src/portal/portal.css'), 'utf8');
  it('binds on the admissions tab, refreshes the student registry after conversion and tears down with the session', () => {
    expect(admin).toContain("import { bindAdmissionsAdmin } from './admissions-admin.js'");
    expect(admin).toMatch(/if \(admissions\) await refreshAdmissions\(navigation\)/);
    expect(admin).toMatch(/onCommitted: \(\) => studentRegistry\.loadRemote\(\)/);
    expect(admin).toContain('admissionsAdmin?.destroy()');
  });
  it('keeps 44px targets and a single column without overflow at 375px', () => {
    expect(css).toMatch(/\.admissions-surface\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.admissions-count\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.admissions-open\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.admissions-detail button\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/@media \(max-width:\s*640px\)\s*\{[^@]*\.admissions-counts\s*\{[^}]*grid-template-columns:\s*repeat\(2/);
  });
});

describe('admin 입학관리 review fixes', () => {
  const fill = (ctx, values) => { for (const [id, v] of Object.entries(values)) ctx.d.getElementById(id).value = v; };
  const submitNew = (ctx) => ctx.d.getElementById('admissionsNewForm').dispatchEvent(new ctx.d.defaultView.Event('submit', { cancelable: true }));
  const base = { admissionsNewName: '새학생', admissionsNewGrade: '중1', admissionsNewGuardian: '아버지', admissionsNewPhone: '010-2222-3333', admissionsNewNote: '' };

  it('reuses the manual request id only while the values stay identical', async () => {
    const fail = () => ({ error: { message: 'Failed to fetch' } });
    const ctx = setup({ admin_create_admission_inquiry: [fail, fail, fail, () => ({ data: 'new-id' })] });
    await ctx.admissions.refresh();
    fill(ctx, base);
    submitNew(ctx); await flush();
    submitNew(ctx); await flush();
    fill(ctx, { admissionsNewPhone: '010-2222-4444' });
    submitNew(ctx); await flush();
    fill(ctx, { admissionsNewPhone: '010-2222-4444', admissionsNewName: ' 새학생 ' });
    submitNew(ctx); await flush();
    expect(fnCalls(ctx.calls, 'admin_create_admission_inquiry').map(([, a]) => a.p_request_id)).toEqual(['rid-1', 'rid-1', 'rid-2', 'rid-2']);
  });

  it('surfaces a request conflict without reusing that id again', async () => {
    const ctx = setup({ admin_create_admission_inquiry: [() => ({ error: { code: '23505', message: 'admission request conflict' } }), () => ({ data: 'new-id' })] });
    await ctx.admissions.refresh();
    fill(ctx, base);
    submitNew(ctx); await flush();
    expect(result(ctx.d)).toBe('같은 요청 번호로 다른 내용이 이미 등록되었습니다. 입력 내용을 확인한 뒤 다시 등록해 주세요.');
    expect(ctx.d.getElementById('admissionsNewName').value).toBe('새학생');
    submitNew(ctx); await flush();
    expect(fnCalls(ctx.calls, 'admin_create_admission_inquiry').map(([, a]) => a.p_request_id)).toEqual(['rid-1', 'rid-2']);
  });

  it('rejects two choices in the same class group locally and explains that a choice is the whole group', async () => {
    const group = [{ iso_weekday: 3, local_start_time: '16:00' }, { iso_weekday: 5, local_start_time: '18:30' }];
    const ctx = setup({ admin_admission_detail: ({ p_inquiry_id }) => ({ data: detailFor(p_inquiry_id, 'new', { rest: {
      options: [option('s1', { class_group_id: 'gA', group_slots: group }), option('s2', { class_group_id: 'gA', iso_weekday: 5, local_start_time: '18:30', group_slots: group }), option('s3', { class_group_id: 'gB' })],
    } }) }) });
    await ctx.admissions.refresh();
    await open(ctx, 'n1');
    expect(ctx.d.querySelector('#admissionsChoice1 option[value="s1"]').textContent).toContain('반 전체 수 16:00, 금 18:30');
    expect(sectionHtml).toContain('반 전체 시간표');
    ctx.d.getElementById('admissionsChoice1').value = 's1';
    ctx.d.getElementById('admissionsChoice2').value = 's2';
    ctx.d.getElementById('admissionsChoicesForm').dispatchEvent(new ctx.d.defaultView.Event('submit', { cancelable: true }));
    await flush();
    expect(fnCalls(ctx.calls, 'admin_set_admission_choices')).toHaveLength(0);
    expect(result(ctx.d)).toBe('1순위와 2순위는 서로 다른 반이어야 합니다. 등록은 반 전체 시간표로 이루어집니다.');
  });

  it('shows the first actual class of the chosen group, never the weekday of the entered date', async () => {
    const wed = [{ iso_weekday: 3, local_start_time: '16:00', effective_from: '2026-01-01', effective_to: null }];
    const ctx = setup({
      admin_admission_detail: ({ p_inquiry_id }) => ({ data: detailFor(p_inquiry_id, 'decision_pending', { rest: { choices: [{ priority: 1, ...option('s1', { group_slots: wed }) }] } }) }),
      admin_convert_admission: () => ({ data: { result: 'converted', student_id: 'st-new', enrollment_id: 'en-new', first_class_on: '2026-12-23' } }),
    });
    await ctx.admissions.refresh();
    await open(ctx, 'd1');
    expect(sectionHtml).not.toContain('첫 수강일');
    ctx.d.getElementById('admissionsEnrolledOn').value = '2026-12-17'; // Thursday
    ctx.d.getElementById('admissionsConvertReview').click();
    await flush();
    const summary = ctx.d.getElementById('admissionsConvertSummary').textContent;
    expect(summary).toContain('등록일: 2026-12-17');
    expect(summary).toContain('첫 수업: 12. 23.(수) 16:00');
    expect(summary).not.toContain('(목)');
    ctx.d.getElementById('admissionsConvertConfirm').click();
    await flush();
    expect(fnCalls(ctx.calls, 'admin_convert_admission')[0][1].p_enrolled_on).toBe('2026-12-17');
    expect(result(ctx.d)).toBe('등록 전환을 완료했습니다. 첫 수업은 12. 23.(수)입니다. 학생 관리 명단에 반영했습니다.');
  });

  it('blocks review when the group has no class on or after the date', async () => {
    const ended = [{ iso_weekday: 3, local_start_time: '16:00', effective_from: '2026-01-01', effective_to: '2026-12-20' }];
    const ctx = setup({ admin_admission_detail: ({ p_inquiry_id }) => ({ data: detailFor(p_inquiry_id, 'decision_pending', { rest: { choices: [{ priority: 1, ...option('s1', { group_slots: ended }) }] } }) }) });
    await ctx.admissions.refresh();
    await open(ctx, 'd1');
    ctx.d.getElementById('admissionsEnrolledOn').value = '2026-12-21';
    ctx.d.getElementById('admissionsConvertReview').click();
    await flush();
    expect(ctx.d.getElementById('admissionsConvertSummary').hidden).toBe(true);
    expect(result(ctx.d)).toBe('등록일 이후 이 반의 수업이 없습니다. 등록일이나 시간표를 확인해 주세요.');
  });
});
