import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindSessionPilotAdmin } from '../src/portal/session-pilot-admin.js';
import { isDailyReportBackendMissing, reportCardAction, DAILY_REPORT_FUNCTIONS } from '../src/portal/daily-report.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const css = readFileSync(resolve(root, 'src/portal/portal.css'), 'utf8');
const start = html.indexOf('<section id=sessionPilotSection');
const sectionHtml = html.slice(start, html.indexOf('\n    </section>', start) + '\n    </section>'.length);
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const C = Object.freeze({
  가: '00000000-0000-4000-8000-000000000101', 나: '00000000-0000-4000-8000-000000000102',
  다: '00000000-0000-4000-8000-000000000103', 라: '00000000-0000-4000-8000-000000000104',
});
const M = Object.freeze({
  가: '00000000-0000-4000-8000-000000000201', 나: '00000000-0000-4000-8000-000000000202',
  다: '00000000-0000-4000-8000-000000000203', 라: '00000000-0000-4000-8000-000000000204',
});
const H = Object.freeze({ h1: '1'.repeat(64), h2: '2'.repeat(64), h3: '3'.repeat(64), h5: '5'.repeat(64), hr: 'a'.repeat(64) });
const nameForCheckin = (id) => Object.keys(C).find((name) => C[name] === id) || String(id).replace('c-', '');
const checkinForMessage = (id) => C[Object.keys(M).find((name) => M[name] === id)] || id;

const item = (name, patch = {}) => ({
  checkin_id: C[name], student_id: 's-' + name, student_name: name, grade: '중2', homework_status: 'complete', first_focus: 'new_progress',
  caution: 'redo', plan_response: null, plan_revision: null, problem_refs: null, checked_in_at: '2099-11-18T07:10:00Z',
  first_task: null, state: 'waiting', priority: 'can_start', priority_rank: 4, intervention: null, checkout: null, ...patch,
});
const QUEUE = { enabled: true, lesson_date: '2099-11-18', items: [item('가'), item('나'), item('다'), item('라')] };
const SOURCE = {
  homework_status: 'partial', first_focus: 'stuck_problem', caution: 'first_line', plan_response: 'confirm', problem_refs: '3, 7-2', attendance_status: 'present',
  intervention: { actual_progress: 'p.31까지', redo_result: 'needs_help', next_first_action: '7번 조건', confirmed_homework: 'p.32', recorded_at: '2099-11-18T07:40:00Z', blocked_note: 'SECRET-BLOCKED' },
  checkout: { goal_status: 'partial', redo_result: 'success', next_problem_refs: '8, 9' },
};
const report = (checkin, patch = {}) => ({
  result: 'existing', message_id: M[nameForCheckin(checkin)], checkin_id: checkin, student_id: 's', student_label: nameForCheckin(checkin), lesson_date: '2099-11-18',
  status: 'draft', revision: 1, body_hash: H.h1, rendered_body: `[시퀀스 수학] c-${nameForCheckin(checkin)} 리포트`, recipient_label: '보호자', recipient_phone_last4: '5432',
  recipient_ready: true, template_approved: true, source_changed: false, dry_run_expected: true, source: SOURCE, ...patch,
});
const previewOf = (r, patch = {}) => ({
  message_id: r.message_id, checkin_id: r.checkin_id, student_label: r.student_label, recipient_label: r.recipient_label, recipient_phone_last4: r.recipient_phone_last4,
  recipient_ready: true, rendered_body: r.rendered_body, revision: r.revision, body_hash: r.body_hash, status: r.status, template_approved: true, source_changed: false, dry_run_expected: true, ...patch,
});
const STATUSES = [
  { checkin_id: C.나, message_id: M.나, status: 'draft', revision: 2, dry_run: false },
  { checkin_id: C.다, message_id: M.다, status: 'approved', revision: 2, dry_run: false },
  { checkin_id: C.라, message_id: M.라, status: 'sent', revision: 3, dry_run: true },
];
const missing = (fn) => ({ error: { code: 'PGRST202', message: `Could not find the function public.${fn}(p_checkin_id) in the schema cache` } });

function setup(handlers = {}) {
  const d = new JSDOM(`<main>${sectionHtml}</main>`).window.document;
  const calls = [];
  const defaults = {
    admin_session_pilot_setting: () => ({ data: { enabled: true, revision: 2 } }),
    admin_session_pilot_queue: () => ({ data: QUEUE }),
    admin_session_pilot_metrics: () => ({ data: null }),
    admin_record_session_intervention: () => ({ data: { result: 'recorded' } }),
    admin_daily_report_queue_status: () => ({ data: STATUSES }),
    admin_create_or_get_daily_report_draft: (args) => ({ data: report(args.p_checkin_id) }),
    admin_daily_report_preview: (args) => ({ data: previewOf(report(checkinForMessage(args.p_message_id))) }),
    admin_update_daily_report_draft: (args) => ({ data: report(checkinForMessage(args.p_message_id), { result: 'saved', revision: args.p_expected_revision + 1, body_hash: H[`h${args.p_expected_revision + 1}`] || 'b'.repeat(64), rendered_body: args.p_rendered_body.trim() }) }),
    admin_approve_daily_report: (args) => ({ data: { result: 'approved', message_id: args.p_message_id, status: 'approved', revision: args.p_expected_revision, body_hash: args.p_expected_body_hash } }),
    admin_publish_daily_report: (args) => ({ data: { result: 'published', message_id: args.p_message_id, status: 'queued', revision: args.p_expected_revision, body_hash: args.p_expected_body_hash, dry_run_expected: true } }),
    admin_regenerate_daily_report_draft: (args) => ({ data: report(checkinForMessage(args.p_message_id), { result: 'regenerated', revision: args.p_expected_revision + 1, body_hash: H.hr, rendered_body: '새 초안' }) }),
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
  const generation = { value: 0 };
  let n = 0;
  const pilot = bindSessionPilotAdmin(d, { client, isCurrent: () => current.value, getGeneration: () => generation.value, newRequestId: () => `rid-${++n}`, now: () => new Date('2099-11-18T08:00:00Z') });
  const $ = (id) => d.getElementById(id);
  return { d, $, client, calls, pilot, current, generation };
}
const cardOf = (d, name) => [...d.querySelectorAll('#sessionPilotQueue > li')].find((li) => li.dataset.studentName === name);
const reportButton = (d, name) => cardOf(d, name).querySelector('.session-pilot-report');
const named = (calls, fn) => calls.filter(([f]) => f === fn);
const click = (el) => el.dispatchEvent(new el.ownerDocument.defaultView.MouseEvent('click', { bubbles: true }));
const type = (ctx, value) => { ctx.$('dailyReportEditor').value = value; ctx.$('dailyReportEditor').dispatchEvent(new ctx.d.defaultView.Event('input', { bubbles: true })); };
async function openReport(ctx, name) {
  await ctx.pilot.refresh();
  click(reportButton(ctx.d, name));
  await flush();
}
async function previewNow(ctx) { click(ctx.$('dailyReportPreviewOpen')); await flush(); }

describe('daily report queue card action', () => {
  it('labels each card from server report state; publication copy always says dry-run', async () => {
    const ctx = setup();
    await ctx.pilot.refresh();
    expect(reportButton(ctx.d, '가').textContent).toBe('리포트 초안 만들기/보기');
    expect(reportButton(ctx.d, '나').textContent).toBe('리포트 초안 편집');
    expect(reportButton(ctx.d, '다').textContent).toBe('리포트 승인됨 · dry-run 발행');
    expect(reportButton(ctx.d, '라').textContent).toContain('보기');
    for (const name of ['다', '라']) expect(cardOf(ctx.d, name).querySelector('.session-pilot-report-status').textContent).toContain('dry-run · 실제 발송 아님');
    for (const btn of ctx.d.querySelectorAll('.session-pilot-report')) expect(btn.disabled).toBe(false);
    expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
    // Existing pilot controls are preserved.
    expect(cardOf(ctx.d, '가').querySelector('.session-pilot-record').textContent).toBe('개입 기록');
  });

  it('maps every state to an action', () => {
    expect(reportCardAction(null, 'ready')).toMatchObject({ label: '리포트 초안 만들기/보기', disabled: false });
    expect(reportCardAction(null, 'missing')).toMatchObject({ disabled: true });
    expect(reportCardAction({ status: 'queued', dry_run: true }, 'ready')).toMatchObject({ readOnly: true });
    expect(reportCardAction({ status: 'failed', dry_run: true }, 'ready').status).toContain('실패');
    expect(reportCardAction({ status: 'delivered', dry_run: true }, 'ready').status).toContain('dry-run · 실제 발송 아님');
  });

  it('degrades gracefully when the report backend is not deployed, without touching the pilot workflow', async () => {
    const ctx = setup({ admin_daily_report_queue_status: () => missing('admin_daily_report_queue_status') });
    await ctx.pilot.refresh();
    expect(ctx.$('sessionPilotAdminNotice').hidden).toBe(true);
    expect(ctx.$('sessionPilotAdminError').textContent).toBe('');
    expect(reportButton(ctx.d, '가').disabled).toBe(true);
    expect(reportButton(ctx.d, '가').textContent).toContain('DB 적용 전');
    click(cardOf(ctx.d, '가').querySelector('.session-pilot-record'));
    ctx.$('sessionPilotInterventionForm').dispatchEvent(new ctx.d.defaultView.Event('submit', { cancelable: true }));
    await flush();
    expect(named(ctx.calls, 'admin_record_session_intervention')).toHaveLength(1);
    expect(ctx.$('sessionPilotAdminResult').textContent).toBe('개입 기록을 저장했습니다.');
    expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
    expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
  });

  const STATUS_FAILURES = {
    permission: () => ({ error: { code: '42501', message: 'admin required' } }),
    'permission denied': () => ({ error: { code: '42501', message: 'permission denied for function admin_daily_report_queue_status' } }),
    'network (thrown)': () => new TypeError('Failed to fetch'),
    'network (error)': () => ({ error: { code: '', message: 'TypeError: Failed to fetch' } }),
    'general db': () => ({ error: { code: 'XX000', message: 'internal error' } }),
    'malformed object': () => ({ data: { items: STATUSES } }),
    'malformed null': () => ({ data: null }),
    'malformed entry': () => ({ data: [{ checkin_id: C.가 }, 'x'] }),
    'near-miss rpc name': () => ({ error: { code: 'PGRST202', message: 'Could not find the function public.admin_daily_report_queue_status_v2(p_lesson_date) in the schema cache' } }),
    'near-miss schema': () => ({ error: { code: '42883', message: 'function private.admin_daily_report_queue_status(date) does not exist' } }),
  };
  for (const [kind, handler] of Object.entries(STATUS_FAILURES)) {
    it(`fails report actions closed on a ${kind} status read failure, but keeps the pilot queue and intervention usable`, async () => {
      const ctx = setup({ admin_daily_report_queue_status: handler });
      await ctx.pilot.refresh();
      // The pilot queue itself loaded normally.
      expect(ctx.$('sessionPilotAdminError').textContent).toBe('');
      expect(ctx.$('sessionPilotAdminNotice').hidden).toBe(true);
      expect(ctx.d.querySelectorAll('#sessionPilotQueue > li')).toHaveLength(4);
      for (const li of ctx.d.querySelectorAll('#sessionPilotQueue > li')) {
        const btn = li.querySelector('.session-pilot-report');
        expect(btn.disabled).toBe(true);
        expect(btn.textContent).not.toContain('리포트 초안 만들기/보기');
        expect(btn.textContent).not.toContain('DB 적용 전');
        expect(li.querySelector('.session-pilot-report-status').textContent).toBe('리포트 상태를 불러오지 못했습니다. 새로고침해 주세요.');
        expect(li.querySelector('.session-pilot-record').disabled).toBe(false);
      }
      click(cardOf(ctx.d, '가').querySelector('.session-pilot-record'));
      ctx.$('sessionPilotInterventionForm').dispatchEvent(new ctx.d.defaultView.Event('submit', { cancelable: true }));
      await flush();
      expect(named(ctx.calls, 'admin_record_session_intervention')).toHaveLength(1);
      expect(ctx.$('sessionPilotAdminResult').textContent).toBe('개입 기록을 저장했습니다.');
      // No report draft is created or opened while its status is unknown.
      expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
      expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
    });
  }

  it('re-enables report actions once a later status read succeeds', async () => {
    const ctx = setup({ admin_daily_report_queue_status: [() => ({ error: { code: '08006', message: 'network down' } }), () => ({ data: STATUSES })] });
    await ctx.pilot.refresh();
    expect(reportButton(ctx.d, '가').disabled).toBe(true);
    await ctx.pilot.refresh();
    expect(reportButton(ctx.d, '가').disabled).toBe(false);
    expect(reportButton(ctx.d, '가').textContent).toBe('리포트 초안 만들기/보기');
    expect(cardOf(ctx.d, '가').querySelector('.session-pilot-report-status').textContent).toBe('');
  });

  it('maps a status read error to a disabled, non-creating action', () => {
    expect(reportCardAction(null, 'error')).toEqual({ label: '리포트 상태 확인 실패', status: '리포트 상태를 불러오지 못했습니다. 새로고침해 주세요.', disabled: true, readOnly: true });
    expect(reportCardAction({ status: 'draft' }, 'error')).toMatchObject({ disabled: true });
    expect(reportCardAction(null, 'unknown')).toMatchObject({ disabled: true });
    expect(reportCardAction({ status: 'NOT_A_REAL_STATUS' }, 'ready')).toMatchObject({ disabled: true, label: '리포트 상태 확인 실패' });
  });

  it('fails actions closed when a status entry contains an unknown server status', async () => {
    const ctx = setup({ admin_daily_report_queue_status: () => ({ data: [{ checkin_id: C.가, status: 'NOT_A_REAL_STATUS' }] }) });
    await ctx.pilot.refresh();
    expect(reportButton(ctx.d, '가').disabled).toBe(true);
    expect(reportButton(ctx.d, '가').textContent).toBe('리포트 상태 확인 실패');
    expect(cardOf(ctx.d, '가').querySelector('.session-pilot-report-status').textContent).toBe('리포트 상태를 불러오지 못했습니다. 새로고침해 주세요.');
  });

  it('fails every report action closed when a post-publication status is not marked dry-run', async () => {
    const data = [{ checkin_id: C.가, message_id: M.가, status: 'queued', revision: 1, dry_run: false }];
    const ctx = setup({ admin_daily_report_queue_status: () => ({ data }) });
    await ctx.pilot.refresh();
    for (const button of ctx.d.querySelectorAll('.session-pilot-report')) {
      expect(button.disabled).toBe(true);
      button.click();
    }
    await flush();
    expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
  });

  for (const [label, data] of [
    ['whitespace checkin id', [{ checkin_id: '   ', status: 'draft' }]],
    ['padded checkin id', [{ checkin_id: ` ${C.가} `, status: 'draft' }]],
    ['non-uuid checkin id', [{ checkin_id: 'not-a-uuid', status: 'draft' }]],
    ['duplicate checkin id', [{ checkin_id: C.가, status: 'draft' }, { checkin_id: C.가, status: 'approved' }]],
    ['whitespace-variant duplicate', [{ checkin_id: C.가, status: 'draft' }, { checkin_id: ` ${C.가} `, status: 'approved' }]],
  ]) {
    it(`fails every report action closed for a ${label}`, async () => {
      const ctx = setup({ admin_daily_report_queue_status: () => ({ data }) });
      await ctx.pilot.refresh();
      for (const button of ctx.d.querySelectorAll('.session-pilot-report')) {
        expect(button.disabled).toBe(true);
        button.click(); // native disabled-button semantics: a user activation cannot dispatch the handler
      }
      await flush();
      expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
    });
  }
});

describe('daily report workbench', () => {
  for (const [label, patch] of [
    ['padded checkin id', { checkin_id: ` ${C.가} ` }],
    ['invalid message id', { message_id: 'not-a-uuid' }],
    ['unknown status', { status: 'unknown' }],
    ['non-positive revision', { revision: 0 }],
    ['non-integer revision', { revision: '1' }],
    ['invalid body hash', { body_hash: 'abc' }],
    ['non-string body', { rendered_body: { text: 'x' } }],
  ]) {
    it(`keeps every workbench mutation disabled for a malformed ${label} response`, async () => {
      const ctx = setup({ admin_create_or_get_daily_report_draft: () => ({ data: report(C.가, patch) }) });
      await openReport(ctx, '가');
      expect(ctx.$('dailyReportResult').textContent).toContain('불러오지 못했습니다');
      for (const id of ['dailyReportSave', 'dailyReportPreviewOpen', 'dailyReportApprove', 'dailyReportPublish', 'dailyReportRegenerate']) {
        expect(ctx.$(id).disabled).toBe(true);
      }
      expect(ctx.$('dailyReportEditor').readOnly).toBe(true);
      expect(named(ctx.calls, 'admin_update_daily_report_draft')).toHaveLength(0);
      expect(named(ctx.calls, 'admin_approve_daily_report')).toHaveLength(0);
      expect(named(ctx.calls, 'admin_publish_daily_report')).toHaveLength(0);
    });
  }

  it('rejects an augmented-array create response and keeps the workbench inert', async () => {
    const malformed = Object.assign([], report(C.가));
    const ctx = setup({ admin_create_or_get_daily_report_draft: () => ({ data: malformed }) });
    await openReport(ctx, '가');
    expect(ctx.$('dailyReportEditor').readOnly).toBe(true);
    for (const id of ['dailyReportSave', 'dailyReportPreviewOpen', 'dailyReportApprove', 'dailyReportPublish', 'dailyReportRegenerate']) expect(ctx.$(id).disabled).toBe(true);
  });

  it('a save response with a non-draft status drops all old authority', async () => {
    const ctx = setup({ admin_update_daily_report_draft: () => ({ data: report(C.가, { status: 'approved', revision: 2, body_hash: H.h2, rendered_body: '고친 문구' }) }) });
    await openReport(ctx, '가');
    type(ctx, '고친 문구');
    ctx.$('dailyReportSave').click();
    await flush();
    expect(ctx.$('dailyReportResult').textContent).toContain('닫고 다시 열어');
    expect(ctx.$('dailyReportPublish').disabled).toBe(true);
    ctx.$('dailyReportPublish').click();
    expect(named(ctx.calls, 'admin_publish_daily_report')).toHaveLength(0);
  });

  it('a malformed regenerate response invalidates the old preview and cannot approve or publish', async () => {
    const ctx = setup({ admin_regenerate_daily_report_draft: () => ({ data: report(C.가, { status: 'approved', revision: 2, body_hash: H.h2 }) }) });
    await openReport(ctx, '가');
    await previewNow(ctx);
    expect(ctx.$('dailyReportApprove').disabled).toBe(false);
    ctx.$('dailyReportRegenerate').click();
    await flush();
    expect(ctx.$('dailyReportApprove').disabled).toBe(true);
    expect(ctx.$('dailyReportPublish').disabled).toBe(true);
    ctx.$('dailyReportApprove').click();
    ctx.$('dailyReportPublish').click();
    expect(named(ctx.calls, 'admin_approve_daily_report')).toHaveLength(0);
    expect(named(ctx.calls, 'admin_publish_daily_report')).toHaveLength(0);
  });

  it('malformed approve and publish transitions are one-shot fail-closed', async () => {
    const badApprove = Object.assign([], { result: 'approved', message_id: M.가, status: 'approved', revision: 1, body_hash: H.h1 });
    const ctx = setup({ admin_approve_daily_report: () => ({ data: badApprove }) });
    await openReport(ctx, '가');
    await previewNow(ctx);
    ctx.$('dailyReportApprove').click();
    await flush();
    expect(named(ctx.calls, 'admin_approve_daily_report')).toHaveLength(1);
    expect(ctx.$('dailyReportApprove').disabled).toBe(true);
    ctx.$('dailyReportApprove').click();
    expect(named(ctx.calls, 'admin_approve_daily_report')).toHaveLength(1);

    const ctx2 = setup({
      admin_create_or_get_daily_report_draft: () => ({ data: report(C.다, { status: 'approved', revision: 2, body_hash: H.h2 }) }),
      admin_publish_daily_report: () => ({ data: { result: 'published', message_id: M.다, status: 'approved', revision: 2, body_hash: H.h2 } }),
    });
    await openReport(ctx2, '다');
    ctx2.$('dailyReportPublish').click();
    await flush();
    expect(named(ctx2.calls, 'admin_publish_daily_report')).toHaveLength(1);
    expect(ctx2.$('dailyReportPublish').disabled).toBe(true);
    ctx2.$('dailyReportPublish').click();
    expect(named(ctx2.calls, 'admin_publish_daily_report')).toHaveLength(1);
  });

  it('rejects endpoint-invalid publish result and status pairs', async () => {
    const ctx = setup({
      admin_create_or_get_daily_report_draft: () => ({ data: report(C.다, { status: 'approved', revision: 2, body_hash: H.h2 }) }),
      admin_publish_daily_report: () => ({ data: { result: 'published', message_id: M.다, status: 'sent', revision: 2, body_hash: H.h2, dry_run_expected: true } }),
    });
    await openReport(ctx, '다');
    ctx.$('dailyReportPublish').click();
    await flush();
    expect(ctx.$('dailyReportResult').textContent).toContain('닫고 다시 열어');
    expect(ctx.$('dailyReportEditor').readOnly).toBe(true);
    expect(named(ctx.calls, 'admin_publish_daily_report')).toHaveLength(1);
  });

  it('a create response cannot grant approved publish authority', async () => {
    const ctx = setup({ admin_create_or_get_daily_report_draft: () => ({ data: report(C.가, { result: 'created', status: 'approved' }) }) });
    await openReport(ctx, '가');
    expect(ctx.$('dailyReportPublish').disabled).toBe(true);
    ctx.$('dailyReportPublish').click();
    expect(named(ctx.calls, 'admin_publish_daily_report')).toHaveLength(0);
  });

  it('saved and regenerated results must advance the expected revision', async () => {
    const saveCtx = setup({ admin_update_daily_report_draft: () => ({ data: report(C.가, { result: 'saved', revision: 1, body_hash: H.h2, rendered_body: '고친 문구' }) }) });
    await openReport(saveCtx, '가');
    type(saveCtx, '고친 문구');
    saveCtx.$('dailyReportSave').click();
    await flush();
    expect(saveCtx.$('dailyReportPreviewOpen').disabled).toBe(true);
    saveCtx.$('dailyReportPreviewOpen').click();
    expect(named(saveCtx.calls, 'admin_daily_report_preview')).toHaveLength(0);

    const regenerateCtx = setup({ admin_regenerate_daily_report_draft: () => ({ data: report(C.가, { result: 'regenerated', revision: 1, body_hash: H.hr, rendered_body: '새 초안' }) }) });
    await openReport(regenerateCtx, '가');
    regenerateCtx.$('dailyReportRegenerate').click();
    await flush();
    expect(regenerateCtx.$('dailyReportPreviewOpen').disabled).toBe(true);
    regenerateCtx.$('dailyReportPreviewOpen').click();
    expect(named(regenerateCtx.calls, 'admin_daily_report_preview')).toHaveLength(0);
  });

  it('wrong endpoint result discriminators fail closed before any next transition', async () => {
    const saveCtx = setup({ admin_update_daily_report_draft: () => ({ data: report(C.가, { result: 'WRONG', revision: 2, body_hash: H.h2, rendered_body: '고친 문구' }) }) });
    await openReport(saveCtx, '가');
    type(saveCtx, '고친 문구');
    saveCtx.$('dailyReportSave').click();
    await flush();
    expect(saveCtx.$('dailyReportPublish').disabled).toBe(true);

    const approveCtx = setup({ admin_approve_daily_report: () => ({ data: { result: 'WRONG', message_id: M.가, status: 'approved', revision: 1, body_hash: H.h1 } }) });
    await openReport(approveCtx, '가');
    await previewNow(approveCtx);
    approveCtx.$('dailyReportApprove').click();
    await flush();
    expect(approveCtx.$('dailyReportPublish').disabled).toBe(true);
    approveCtx.$('dailyReportPublish').click();
    expect(named(approveCtx.calls, 'admin_publish_daily_report')).toHaveLength(0);

    const publishCtx = setup({
      admin_create_or_get_daily_report_draft: () => ({ data: report(C.다, { status: 'approved', revision: 2, body_hash: H.h2 }) }),
      admin_publish_daily_report: () => ({ data: { result: 'WRONG', message_id: M.다, status: 'queued', revision: 2, body_hash: H.h2, dry_run_expected: true } }),
    });
    await openReport(publishCtx, '다');
    publishCtx.$('dailyReportPublish').click();
    await flush();
    expect(publishCtx.$('dailyReportPublish').disabled).toBe(true);
  });

  it('opens one draft right after an intervention commit, with one editable body and read-only source facts', async () => {
    const ctx = setup();
    await ctx.pilot.refresh();
    click(cardOf(ctx.d, '가').querySelector('.session-pilot-record'));
    ctx.$('sessionPilotActualProgress').value = 'p.31까지';
    ctx.$('sessionPilotInterventionForm').dispatchEvent(new ctx.d.defaultView.Event('submit', { cancelable: true }));
    await flush();
    expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toEqual([['admin_create_or_get_daily_report_draft', { p_checkin_id: C.가 }]]);
    expect(ctx.$('dailyReportWorkbench').hidden).toBe(false);
    expect(ctx.$('dailyReportTitle').textContent).toContain('가');
    expect(ctx.$('dailyReportEditor').value).toBe('[시퀀스 수학] c-가 리포트');
    const wb = ctx.$('dailyReportWorkbench');
    expect(wb.querySelectorAll('textarea')).toHaveLength(1);
    expect(wb.querySelectorAll('input:not(#dailyReportShareInput), select')).toHaveLength(0);
    const summary = ctx.$('dailyReportSourceSummary').textContent;
    expect(summary).toContain('p.31까지');
    expect(summary).toContain('8, 9');
    expect(summary).not.toContain('재풀이(선생님)');
    expect(summary).not.toContain('재풀이(학생)');
    expect(summary).not.toContain('SECRET-BLOCKED');
    expect(ctx.$('dailyReportSourceSummary').querySelectorAll('input, textarea')).toHaveLength(0);
    expect(ctx.d.activeElement).toBe(ctx.$('dailyReportTitle'));
    // Workbench sits after the queue and before the metrics panel.
    const order = [...ctx.d.querySelectorAll('#sessionPilotQueue, #dailyReportWorkbench, #sessionPilotMetricsPanel')].map((n) => n.id);
    expect(order).toEqual(['sessionPilotQueue', 'dailyReportWorkbench', 'sessionPilotMetricsPanel']);
  });

  it('renders remote text as text only', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const ctx = setup({ admin_create_or_get_daily_report_draft: () => ({ data: report(C.가, { rendered_body: evil, student_label: evil, recipient_label: evil, source: { ...SOURCE, problem_refs: evil } }) }),
      admin_daily_report_preview: () => ({ data: previewOf(report(C.가, { rendered_body: evil, recipient_label: evil })) }) });
    await openReport(ctx, '가');
    await previewNow(ctx);
    expect(ctx.$('dailyReportWorkbench').querySelector('img')).toBeNull();
    expect(ctx.$('dailyReportEditor').value).toBe(evil);
    expect(ctx.$('dailyReportPreviewBody').textContent).toBe(evil);
  });

  it('previews exactly the server body and recipient label/last4, and approves only that revision/hash', async () => {
    const ctx = setup({ admin_daily_report_preview: () => ({ data: previewOf(report(C.나, { revision: 2, body_hash: H.h2, rendered_body: '서버 본문\n둘째 줄' })) }),
      admin_create_or_get_daily_report_draft: () => ({ data: report(C.나, { revision: 2, body_hash: H.h2, rendered_body: '서버 본문\n둘째 줄' }) }) });
    await openReport(ctx, '나');
    expect(ctx.$('dailyReportApprove').disabled).toBe(true);
    await previewNow(ctx);
    expect(ctx.$('dailyReportPreview').hidden).toBe(false);
    expect(ctx.$('dailyReportPreviewBody').textContent).toBe('서버 본문\n둘째 줄');
    expect(ctx.$('dailyReportPreviewRecipient').textContent).toBe('받는 분: 보호자 (끝자리 5432) · dry-run · 실제 발송 아님');
    expect(ctx.$('dailyReportApprove').disabled).toBe(false);
    click(ctx.$('dailyReportApprove'));
    click(ctx.$('dailyReportApprove'));
    await flush();
    expect(named(ctx.calls, 'admin_approve_daily_report')).toEqual([['admin_approve_daily_report', { p_message_id: M.나, p_expected_revision: 2, p_expected_body_hash: H.h2 }]]);
    expect(ctx.$('dailyReportResult').textContent).toContain('승인했습니다');
    expect(ctx.$('dailyReportPublish').disabled).toBe(false);
    expect(ctx.$('dailyReportPublish').textContent).toContain('dry-run · 실제 발송 아님');
    click(ctx.$('dailyReportPublish'));
    click(ctx.$('dailyReportPublish'));
    await flush();
    expect(named(ctx.calls, 'admin_publish_daily_report')).toEqual([['admin_publish_daily_report', { p_message_id: M.나, p_expected_revision: 2, p_expected_body_hash: H.h2 }]]);
    expect(ctx.$('dailyReportResult').textContent).toContain('dry-run · 실제 발송 아님');
    expect(ctx.$('dailyReportEditor').readOnly).toBe(true);
    expect(ctx.$('dailyReportSave').disabled).toBe(true);
  });

  it('refuses to approve a preview whose revision/hash differs from the loaded draft', async () => {
    const ctx = setup({ admin_daily_report_preview: () => ({ data: previewOf(report(C.가, { revision: 5, body_hash: H.h5 })) }) });
    await openReport(ctx, '가');
    await previewNow(ctx);
    expect(ctx.$('dailyReportApprove').disabled).toBe(true);
    expect(ctx.$('dailyReportResult').textContent).toContain('다른 사용자가');
  });

  it('a preview reporting source_changed warns, keeps approval disabled and offers only explicit regeneration', async () => {
    const ctx = setup({ admin_daily_report_preview: (args) => ({ data: previewOf(report(checkinForMessage(args.p_message_id)), { source_changed: true }) }) });
    await openReport(ctx, '가');
    expect(ctx.$('dailyReportSourceChanged').hidden).toBe(true);
    await previewNow(ctx);
    expect(ctx.$('dailyReportSourceChanged').hidden).toBe(false);
    expect(ctx.$('dailyReportResult').textContent).toContain('초안 이후 수업 기록이 바뀌었습니다');
    expect(ctx.$('dailyReportApprove').disabled).toBe(true);
    click(ctx.$('dailyReportApprove'));
    await flush();
    expect(named(ctx.calls, 'admin_approve_daily_report')).toHaveLength(0);
    expect(ctx.$('dailyReportRegenerate').disabled).toBe(false);
    expect(named(ctx.calls, 'admin_regenerate_daily_report_draft')).toHaveLength(0);
    click(ctx.$('dailyReportRegenerate'));
    await flush();
    expect(named(ctx.calls, 'admin_regenerate_daily_report_draft')).toEqual([['admin_regenerate_daily_report_draft', { p_message_id: M.가, p_expected_revision: 1 }]]);
  });

  it('editing invalidates the preview immediately; an unsaved edit cannot be previewed or approved', async () => {
    const ctx = setup();
    await openReport(ctx, '가');
    await previewNow(ctx);
    expect(ctx.$('dailyReportApprove').disabled).toBe(false);
    type(ctx, '수정 중');
    expect(ctx.$('dailyReportPreview').hidden).toBe(true);
    expect(ctx.$('dailyReportPreviewBody').textContent).toBe('');
    expect(ctx.$('dailyReportApprove').disabled).toBe(true);
    await previewNow(ctx);
    expect(named(ctx.calls, 'admin_daily_report_preview')).toHaveLength(1);
    expect(ctx.$('dailyReportResult').textContent).toContain('먼저 저장');
  });

  it('an edit made while a preview read is in flight discards that preview', async () => {
    const slow = deferred();
    const ctx = setup({ admin_daily_report_preview: () => slow.promise });
    await openReport(ctx, '가');
    click(ctx.$('dailyReportPreviewOpen'));
    type(ctx, '바뀐 문구');
    slow.resolve({ data: previewOf(report(C.가)) });
    await flush();
    expect(ctx.$('dailyReportPreview').hidden).toBe(true);
    expect(ctx.$('dailyReportApprove').disabled).toBe(true);
  });

  it('saves with the revision captured before the await, once per double click, and reports stale saves', async () => {
    const ctx = setup({ admin_update_daily_report_draft: [() => ({ data: report(C.가, { result: 'saved', revision: 2, body_hash: H.h2, rendered_body: '고친 문구' }) }),
      () => ({ error: { code: '40001', message: 'daily report revision changed' } })] });
    await openReport(ctx, '가');
    type(ctx, '고친 문구');
    click(ctx.$('dailyReportSave'));
    click(ctx.$('dailyReportSave'));
    await flush();
    expect(named(ctx.calls, 'admin_update_daily_report_draft')).toEqual([['admin_update_daily_report_draft', { p_message_id: M.가, p_expected_revision: 1, p_rendered_body: '고친 문구' }]]);
    expect(ctx.$('dailyReportResult').textContent).toContain('저장했습니다');
    type(ctx, '또 고침');
    click(ctx.$('dailyReportSave'));
    await flush();
    expect(named(ctx.calls, 'admin_update_daily_report_draft')[1][1]).toMatchObject({ p_expected_revision: 2 });
    expect(ctx.$('dailyReportResult').textContent).toBe('다른 사용자가 먼저 변경했습니다. 최신 상태를 확인해 주세요.');
    // A stale draft cannot be previewed into an approval.
    await previewNow(ctx);
    expect(ctx.$('dailyReportApprove').disabled).toBe(true);
  });

  it('a stale approve or publish is reported as a conflict, never as success', async () => {
    const ctx = setup({ admin_approve_daily_report: () => ({ error: { code: '40001', message: 'daily report revision changed' } }) });
    await openReport(ctx, '가');
    await previewNow(ctx);
    click(ctx.$('dailyReportApprove'));
    await flush();
    expect(ctx.$('dailyReportResult').textContent).toBe('다른 사용자가 먼저 변경했습니다. 최신 상태를 확인해 주세요.');
    expect(ctx.$('dailyReportPublish').disabled).toBe(true);
  });

  it('opens approved reports for dry-run publish without re-approval, and later states read-only', async () => {
    const ctx = setup({ admin_create_or_get_daily_report_draft: (args) => ({ data: report(args.p_checkin_id, { status: args.p_checkin_id === C.다 ? 'approved' : 'sent', revision: 2, body_hash: H.h2 }) }) });
    await openReport(ctx, '다');
    expect(ctx.$('dailyReportPublish').disabled).toBe(false);
    expect(ctx.$('dailyReportApprove').disabled).toBe(true);
    expect(ctx.$('dailyReportEditor').readOnly).toBe(true);
    click(ctx.$('dailyReportPublish'));
    await flush();
    expect(named(ctx.calls, 'admin_publish_daily_report')[0][1]).toEqual({ p_message_id: M.다, p_expected_revision: 2, p_expected_body_hash: H.h2 });
    click(ctx.$('dailyReportClose'));
    click(reportButton(ctx.d, '라'));
    await flush();
    for (const id of ['dailyReportSave', 'dailyReportApprove', 'dailyReportPublish']) expect(ctx.$(id).disabled).toBe(true);
    expect(ctx.$('dailyReportEditor').readOnly).toBe(true);
    expect(ctx.$('dailyReportStatus').textContent).toContain('dry-run · 실제 발송 아님');
  });

  it('flags a changed source and regenerates only on explicit request with the captured revision', async () => {
    const ctx = setup({ admin_create_or_get_daily_report_draft: () => ({ data: report(C.가, { source_changed: true, revision: 3, body_hash: H.h3, rendered_body: '선생님 수정본' }) }) });
    await openReport(ctx, '가');
    expect(ctx.$('dailyReportSourceChanged').hidden).toBe(false);
    expect(ctx.$('dailyReportEditor').value).toBe('선생님 수정본');
    expect(named(ctx.calls, 'admin_regenerate_daily_report_draft')).toHaveLength(0);
    click(ctx.$('dailyReportRegenerate'));
    await flush();
    expect(named(ctx.calls, 'admin_regenerate_daily_report_draft')).toEqual([['admin_regenerate_daily_report_draft', { p_message_id: M.가, p_expected_revision: 3 }]]);
    expect(ctx.$('dailyReportEditor').value).toBe('새 초안');
    expect(ctx.$('dailyReportSourceChanged').hidden).toBe(true);
  });

  it('keeps the committed result truthful when the follow-up refresh fails', async () => {
    const ctx = setup();
    await openReport(ctx, '가');
    await previewNow(ctx);
    ctx.client.rpc.mockImplementation(async (fn, args) => {
      ctx.calls.push([fn, args]);
      if (fn === 'admin_approve_daily_report') return { data: { result: 'approved', message_id: M.가, status: 'approved', revision: 1, body_hash: H.h1 } };
      return { error: { code: '08006', message: 'network down' } };
    });
    click(ctx.$('dailyReportApprove'));
    await flush();
    expect(ctx.$('dailyReportResult').textContent).toBe('승인했습니다. 처리는 완료됐지만 화면 새로고침에 실패했습니다.');
    expect(ctx.$('dailyReportPublish').disabled).toBe(false);
  });
});

describe('daily report latest-only guards', () => {
  it('navigation away and back cannot resurrect an old deferred report load', async () => {
    const slow = deferred();
    const ctx = setup({ admin_create_or_get_daily_report_draft: () => slow.promise });
    await ctx.pilot.refresh();
    click(reportButton(ctx.d, '가'));
    ctx.current.value = false;
    ctx.generation.value += 1;
    ctx.current.value = true;
    ctx.generation.value += 1;
    ctx.pilot.invalidate();
    slow.resolve({ data: report(C.가, { rendered_body: 'STALE-OLD-NAV' }) });
    await flush();
    expect(ctx.$('dailyReportEditor').value).not.toContain('STALE-OLD-NAV');
    expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
    expect(ctx.$('dailyReportEditor').value).toBe('');
  });
  it('applies only the latest selection when loads resolve out of order, and suppresses stale failures', async () => {
    const slowA = deferred();
    const slowFail = deferred();
    const ctx = setup({ admin_create_or_get_daily_report_draft: (args) => (args.p_checkin_id === C.가 ? slowA.promise : args.p_checkin_id === C.다 ? slowFail.promise : { data: report(args.p_checkin_id) }) });
    await ctx.pilot.refresh();
    click(reportButton(ctx.d, '가'));
    click(reportButton(ctx.d, '다'));
    click(reportButton(ctx.d, '나'));
    await flush();
    slowA.resolve({ data: report(C.가) });
    slowFail.resolve({ error: { code: '42501', message: 'admin required' } });
    await flush();
    expect(ctx.$('dailyReportEditor').value).toBe('[시퀀스 수학] c-나 리포트');
    expect(ctx.$('dailyReportTitle').textContent).toContain('나');
    expect(ctx.$('dailyReportResult').textContent).toBe('');
  });

  it('a save in flight for one card never writes into another selected card', async () => {
    const slow = deferred();
    const ctx = setup({ admin_update_daily_report_draft: () => slow.promise });
    await openReport(ctx, '가');
    type(ctx, '가 문구');
    click(ctx.$('dailyReportSave'));
    click(reportButton(ctx.d, '나'));
    await flush();
    slow.resolve({ data: report(C.가, { result: 'saved', revision: 2, rendered_body: '가 문구' }) });
    await flush();
    expect(named(ctx.calls, 'admin_update_daily_report_draft')[0][1]).toMatchObject({ p_message_id: M.가, p_expected_revision: 1 });
    expect(ctx.$('dailyReportEditor').value).toBe('[시퀀스 수학] c-나 리포트');
    expect(ctx.$('dailyReportResult').textContent).toBe('');
    // The new selection is not blocked by the old card's in-flight write.
    type(ctx, '나 문구');
    click(ctx.$('dailyReportSave'));
    await flush();
    expect(named(ctx.calls, 'admin_update_daily_report_draft').at(-1)[1]).toMatchObject({ p_message_id: M.나 });
  });

  it('close invalidates in-flight success and failure, clears preview, and returns focus to the originating card', async () => {
    const slow = deferred();
    const ctx = setup({ admin_update_daily_report_draft: () => slow.promise });
    await openReport(ctx, '가');
    await previewNow(ctx);
    type(ctx, '닫기 전 수정');
    click(ctx.$('dailyReportSave'));
    click(ctx.$('dailyReportClose'));
    expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
    expect(ctx.$('dailyReportEditor').value).toBe('');
    expect(ctx.$('dailyReportPreviewBody').textContent).toBe('');
    expect(ctx.d.activeElement).toBe(reportButton(ctx.d, '가'));
    slow.resolve({ error: { code: '40001', message: 'daily report revision changed' } });
    await flush();
    expect(ctx.$('dailyReportResult').textContent).toBe('');
    expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
  });

  it('close falls back to the queue refresh button when the originating card is gone', async () => {
    const ctx = setup({ admin_session_pilot_queue: [() => ({ data: QUEUE }), () => ({ data: { ...QUEUE, items: [item('나')] } })] });
    await openReport(ctx, '가');
    await ctx.pilot.refresh();
    expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
    expect(ctx.$('sessionPilotAdminResult').textContent).toContain('사라져');
    expect(ctx.d.activeElement).toBe(ctx.$('sessionPilotRefresh'));
  });

  it('navigation away or logout drops in-flight loads and teardown clears the workbench', async () => {
    const slow = deferred();
    const ctx = setup({ admin_create_or_get_daily_report_draft: () => slow.promise });
    await ctx.pilot.refresh();
    click(reportButton(ctx.d, '가'));
    ctx.current.value = false;
    slow.resolve({ data: report(C.가) });
    await flush();
    expect(ctx.$('dailyReportEditor').value).toBe('');
    ctx.current.value = true;
    await openReport(ctx, '나');
    expect(ctx.$('dailyReportWorkbench').hidden).toBe(false);
    ctx.pilot.destroy();
    expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
    expect(ctx.$('dailyReportEditor').value).toBe('');
  });

  it('shows the rollout notice only for the exact missing RPC; other errors stay visible', async () => {
    const ctx = setup({ admin_create_or_get_daily_report_draft: [() => missing('admin_create_or_get_daily_report_draft'), () => ({ error: { code: '42501', message: 'admin required' } })] });
    await openReport(ctx, '가');
    expect(ctx.$('dailyReportNotice').hidden).toBe(false);
    expect(ctx.$('dailyReportSave').disabled).toBe(true);
    expect(ctx.$('dailyReportResult').textContent).toBe('');
    click(ctx.$('dailyReportClose'));
    click(reportButton(ctx.d, '나'));
    await flush();
    expect(ctx.$('dailyReportNotice').hidden).toBe(true);
    expect(ctx.$('dailyReportResult').textContent).toBe('리포트를 불러오지 못했습니다: admin required');
  });
});

describe('intervention continuation is bound to its selection intent', () => {
  const submit = (ctx) => ctx.$('sessionPilotInterventionForm').dispatchEvent(new ctx.d.defaultView.Event('submit', { cancelable: true }));
  const recordButton = (ctx, name) => cardOf(ctx.d, name).querySelector('.session-pilot-record');
  async function pendingFor(name, outcome) {
    const slow = deferred();
    const ctx = setup({ admin_record_session_intervention: () => slow.promise });
    await ctx.pilot.refresh();
    click(recordButton(ctx, name));
    submit(ctx);
    await flush();
    expect(named(ctx.calls, 'admin_record_session_intervention')).toHaveLength(1);
    return { ctx, settle: async () => { slow.resolve(outcome); await flush(); } };
  }
  const OK = { data: { result: 'recorded' } };
  const FAIL = { error: { code: '40001', message: 'state changed' } };

  for (const [label, outcome] of [['success', OK], ['failure', FAIL]]) {
    it(`pending → close: an old ${label} leaves result, focus and report untouched`, async () => {
      const { ctx, settle } = await pendingFor('가', outcome);
      click(ctx.$('sessionPilotInterventionCancel'));
      expect(ctx.$('sessionPilotInterventionForm').hidden).toBe(true);
      recordButton(ctx, '다').focus();
      const queueReads = named(ctx.calls, 'admin_session_pilot_queue').length;
      await settle();
      expect(ctx.$('sessionPilotAdminResult').textContent).toBe('');
      expect(ctx.d.activeElement).toBe(recordButton(ctx, '다'));
      expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
      expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
      expect(ctx.$('sessionPilotInterventionForm').hidden).toBe(true);
      // A committed old write still refreshes the shared queue; a failed one does not need to.
      if (outcome === OK) expect(named(ctx.calls, 'admin_session_pilot_queue').length).toBe(queueReads + 1);
    });

    it(`pending → select B: an old ${label} never closes, refocuses or overwrites B`, async () => {
      const { ctx, settle } = await pendingFor('가', outcome);
      click(recordButton(ctx, '나'));
      expect(ctx.$('sessionPilotInterventionTitle').textContent).toContain('나');
      ctx.$('sessionPilotActualProgress').value = '나 입력 중';
      ctx.$('sessionPilotActualProgress').focus();
      await settle();
      expect(ctx.$('sessionPilotInterventionForm').hidden).toBe(false);
      expect(ctx.$('sessionPilotInterventionTitle').textContent).toContain('나');
      expect(ctx.$('sessionPilotActualProgress').value).toBe('나 입력 중');
      expect(ctx.d.activeElement).toBe(ctx.$('sessionPilotActualProgress'));
      expect(ctx.$('sessionPilotAdminResult').textContent).toBe('');
      expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
      expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
      // B is not blocked once the old write settled, and B's own save completes normally.
      ctx.client.rpc.mockImplementation(async (fn, args) => {
        ctx.calls.push([fn, args]);
        if (fn === 'admin_record_session_intervention') return OK;
        if (fn === 'admin_session_pilot_setting') return { data: { enabled: true, revision: 2 } };
        if (fn === 'admin_session_pilot_queue') return { data: QUEUE };
        if (fn === 'admin_daily_report_queue_status') return { data: STATUSES };
        if (fn === 'admin_create_or_get_daily_report_draft') return { data: report(args.p_checkin_id) };
        return { data: null };
      });
      submit(ctx);
      await flush();
      expect(named(ctx.calls, 'admin_record_session_intervention').at(-1)[1]).toMatchObject({ p_checkin_id: C.나 });
      expect(ctx.$('sessionPilotAdminResult').textContent).toBe('개입 기록을 저장했습니다.');
      expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toEqual([['admin_create_or_get_daily_report_draft', { p_checkin_id: C.나 }]]);
    });

    it(`pending → reopen the same card: an old ${label} is stale for the new intent`, async () => {
      const { ctx, settle } = await pendingFor('가', outcome);
      click(ctx.$('sessionPilotInterventionCancel'));
      click(recordButton(ctx, '가'));
      await settle();
      expect(ctx.$('sessionPilotInterventionForm').hidden).toBe(false);
      expect(ctx.d.activeElement).toBe(ctx.$('sessionPilotInterventionTitle'));
      expect(ctx.$('sessionPilotAdminResult').textContent).toBe('');
      expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
    });

    it(`pending → open another report: an old ${label} never closes it or reopens the old report`, async () => {
      const { ctx, settle } = await pendingFor('가', outcome);
      click(reportButton(ctx.d, '나'));
      await flush();
      expect(ctx.$('dailyReportTitle').textContent).toContain('나');
      await settle();
      expect(ctx.$('dailyReportWorkbench').hidden).toBe(false);
      expect(ctx.$('dailyReportTitle').textContent).toContain('나');
      expect(ctx.$('dailyReportEditor').value).toBe('[시퀀스 수학] c-나 리포트');
      expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft').map(([, a]) => a.p_checkin_id)).toEqual([C.나]);
      expect(ctx.$('sessionPilotAdminResult').textContent).toBe('');
      expect(ctx.d.activeElement).toBe(ctx.$('dailyReportTitle'));
    });

    it(`pending → logout/navigation: an old ${label} has no visible side effects`, async () => {
      const { ctx, settle } = await pendingFor('가', outcome);
      ctx.current.value = false;
      await settle();
      expect(ctx.$('sessionPilotAdminResult').textContent).toBe('');
      expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
      expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
    });

    it(`pending → navigate away and back: an old ${label} cannot regain freshness`, async () => {
      const { ctx, settle } = await pendingFor('가', outcome);
      ctx.current.value = false;
      ctx.generation.value += 1;
      ctx.current.value = true;
      ctx.generation.value += 1;
      ctx.pilot.invalidate();
      recordButton(ctx, '다').focus();
      await settle();
      expect(ctx.$('sessionPilotAdminResult').textContent).toBe('');
      expect(ctx.d.activeElement).toBe(recordButton(ctx, '다'));
      expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
      expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
      expect(ctx.$('sessionPilotInterventionForm').hidden).toBe(true);
    });

    it(`pending → teardown: an old ${label} after destroy opens nothing`, async () => {
      const { ctx, settle } = await pendingFor('가', outcome);
      ctx.pilot.destroy();
      await settle();
      expect(ctx.$('sessionPilotAdminResult').textContent).toBe('');
      expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
      expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
      expect(ctx.$('sessionPilotInterventionForm').hidden).toBe(true);
    });
  }

  it('a new intent during the post-commit refresh suppresses the old result, focus and report open', async () => {
    const slowQueue = deferred();
    const ctx = setup({ admin_session_pilot_queue: [() => ({ data: QUEUE }), () => slowQueue.promise] });
    await ctx.pilot.refresh();
    click(recordButton(ctx, '가'));
    submit(ctx);
    await flush();
    expect(ctx.$('sessionPilotInterventionForm').hidden).toBe(true);
    click(recordButton(ctx, '나'));
    slowQueue.resolve({ data: QUEUE });
    await flush();
    expect(ctx.$('sessionPilotInterventionTitle').textContent).toContain('나');
    expect(ctx.d.activeElement).toBe(ctx.$('sessionPilotInterventionTitle'));
    expect(ctx.$('sessionPilotAdminResult').textContent).toBe('');
    expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
  });

  it('a superseded post-commit refresh cannot authorize report open from stale backend state', async () => {
    const slowA = deferred();
    const slowB = deferred();
    const ctx = setup({
      admin_session_pilot_queue: [() => ({ data: QUEUE }), () => slowA.promise, () => slowB.promise],
      admin_daily_report_queue_status: [() => ({ data: STATUSES }), () => ({ data: STATUSES }), () => ({ data: [{ checkin_id: '   ', status: 'draft' }] })],
    });
    await ctx.pilot.refresh();
    click(recordButton(ctx, '가'));
    submit(ctx);
    await flush();
    // Refresh A is waiting. Manual refresh B supersedes it and will fail report status closed.
    click(ctx.$('sessionPilotRefresh'));
    await flush();
    slowA.resolve({ data: QUEUE });
    await flush();
    expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
    slowB.resolve({ data: QUEUE });
    await flush();
    expect(reportButton(ctx.d, '가').disabled).toBe(true);
    expect(named(ctx.calls, 'admin_create_or_get_daily_report_draft')).toHaveLength(0);
    expect(ctx.$('dailyReportWorkbench').hidden).toBe(true);
  });
});

describe('daily report backend detection', () => {
  it('matches only the exact public identifier with PostgreSQL identifier boundaries', () => {
    for (const fn of DAILY_REPORT_FUNCTIONS) {
      expect(isDailyReportBackendMissing({ code: 'PGRST202', message: `Could not find the function public.${fn}(p_x) in the schema cache` })).toBe(true);
      expect(isDailyReportBackendMissing({ code: 'PGRST202', message: `Could not find the function public.${fn} without parameters in the schema cache` })).toBe(true);
      expect(isDailyReportBackendMissing({ code: '42883', message: `function public.${fn}(uuid) does not exist` })).toBe(true);
      for (const near of [`public.${fn}2(uuid)`, `public.${fn}$x(uuid)`, `public.${fn}_v2(uuid)`, `xpublic.${fn}(uuid)`, `private.${fn}(uuid)`, `public.x${fn}(uuid)`]) {
        expect([near, isDailyReportBackendMissing({ code: '42883', message: `function ${near} does not exist` })]).toEqual([near, false]);
      }
      expect(isDailyReportBackendMissing({ code: '42501', message: `permission denied for function ${fn}` })).toBe(false);
    }
    expect(isDailyReportBackendMissing({ code: 'PGRST202', message: 'Could not find the function public.admin_session_pilot_queue(p_lesson_date)' })).toBe(false);
    expect(isDailyReportBackendMissing(new TypeError('Failed to fetch'))).toBe(false);
    expect(isDailyReportBackendMissing(null)).toBe(false);
    expect(isDailyReportBackendMissing({ code: 'PGRST202' })).toBe(false);
  });
});

describe('daily report UI contracts', () => {
  it('never reaches a provider or dispatch endpoint from browser code', async () => {
    const sources = ['src/portal/daily-report-admin.js', 'src/portal/daily-report.js', 'src/portal/session-pilot-admin.js'].map((p) => readFileSync(resolve(root, p), 'utf8')).join('\n');
    for (const banned of ['service_claim', 'service_record', 'parent-message-dispatch', 'functions/v1', 'fetch(', 'kakao', 'innerHTML', 'insertAdjacentHTML']) expect([banned, sources.includes(banned)]).toEqual([banned, false]);
    const ctx = setup();
    await openReport(ctx, '가');
    await previewNow(ctx);
    click(ctx.$('dailyReportApprove'));
    await flush();
    click(ctx.$('dailyReportPublish'));
    await flush();
    const allowed = new Set(['admin_session_pilot_setting', 'admin_session_pilot_queue', 'admin_session_pilot_metrics', ...DAILY_REPORT_FUNCTIONS]);
    expect(ctx.calls.map(([fn]) => fn).filter((fn) => !allowed.has(fn))).toEqual([]);
  });

  it('declares every workbench id once, hidden by default, inside the pilot section', () => {
    const ids = ['dailyReportWorkbench', 'dailyReportTitle', 'dailyReportSourceSummary', 'dailyReportEditor', 'dailyReportResult', 'dailyReportPreview',
      'dailyReportPreviewOpen', 'dailyReportPreviewClose', 'dailyReportSave', 'dailyReportApprove', 'dailyReportPublish', 'dailyReportClose'];
    for (const id of ids) {
      const pattern = new RegExp(`id=${id}(?=[\\s>])`, 'g');
      expect([id, (html.match(pattern) || []).length]).toEqual([id, 1]);
      expect([id, pattern.test(sectionHtml)]).toEqual([id, true]);
    }
    const d = new JSDOM(`<main>${sectionHtml}</main>`).window.document;
    expect(d.getElementById('dailyReportWorkbench').hidden).toBe(true);
    expect(d.getElementById('dailyReportPreview').hidden).toBe(true);
    expect(d.getElementById('dailyReportEditor').getAttribute('maxlength')).toBe('1000');
    expect(d.querySelector('label[for=dailyReportEditor]')).not.toBeNull();
  });

  it('keeps 44px+ targets (48px primary), a one-column layout at 640px and visible focus', () => {
    expect(css).toMatch(/\.session-pilot-report\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.daily-report-workbench button\s*\{[^}]*min-height:\s*48px/);
    expect(css).toMatch(/\.daily-report-workbench textarea\s*\{[^}]*box-sizing:\s*border-box[^}]*width:\s*100%/);
    expect(css).toMatch(/\.daily-report-workbench\s*\{[^}]*min-width:\s*0[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/@media \(max-width:\s*640px\)\s*\{[^@]*\.daily-report-actions\s*\{[^}]*grid-template-columns:\s*1fr/);
    expect(css).toMatch(/@media \(max-width:\s*640px\)\s*\{[^@]*\.daily-report-actions button\s*\{[^}]*width:\s*100%/);
    expect(css).toMatch(/\.daily-report-preview-body\s*\{[^}]*white-space:\s*pre-wrap/);
    expect(css).toMatch(/\.session-pilot-admin :focus-visible\{outline:3px solid/);
  });
});
