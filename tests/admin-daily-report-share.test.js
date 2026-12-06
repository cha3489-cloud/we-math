import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { bindSessionPilotAdmin } from '../src/portal/session-pilot-admin.js';
import { isShareBackendMissing, isShareIssueResponse, shareLink, SHARE_FUNCTIONS } from '../src/portal/daily-report.js';

const root = resolve(import.meta.dirname, '..');
const html = readFileSync(resolve(root, 'admin/index.html'), 'utf8');
const start = html.indexOf('<section id=sessionPilotSection');
const sectionHtml = html.slice(start, html.indexOf('\n    </section>', start) + '\n    </section>'.length);
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

const NOW = new Date('2099-11-18T08:00:00Z');
const C = Object.freeze({ 가: '00000000-0000-4000-8000-000000000101', 나: '00000000-0000-4000-8000-000000000102' });
const M = Object.freeze({ 가: '00000000-0000-4000-8000-000000000201', 나: '00000000-0000-4000-8000-000000000202' });
const H = Object.freeze({ h1: '1'.repeat(64), h2: '2'.repeat(64) });
// Test fixture tokens only (well-formed shape, never issued by any database).
const TOKEN = 'Q2xhdWRlLXRlc3QtdG9rZW4tbm90LWEtc2VjcmV0LXg';
const TOKEN2 = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBE';
const EXPIRES = '2099-12-02T08:00:00+00:00';
const nameOf = (checkin) => Object.keys(C).find((k) => C[k] === checkin);
const item = (name) => ({
  checkin_id: C[name], student_id: 's-' + name, student_name: name, grade: '중2', homework_status: 'complete', first_focus: 'new_progress',
  caution: 'redo', plan_response: null, plan_revision: null, problem_refs: null, checked_in_at: '2099-11-18T07:10:00Z',
  first_task: null, state: 'waiting', priority: 'can_start', priority_rank: 4, intervention: null, checkout: null,
});
const report = (checkin, patch = {}) => ({
  result: 'existing', message_id: M[nameOf(checkin)], checkin_id: checkin, student_id: 's', student_label: nameOf(checkin), lesson_date: '2099-11-18',
  status: 'approved', revision: 2, body_hash: H.h2, rendered_body: `${nameOf(checkin)} 리포트`, recipient_label: '보호자', recipient_phone_last4: '5432',
  recipient_ready: true, template_approved: true, source_changed: false, dry_run_expected: true, source: {}, ...patch,
});

function setup({ handlers = {}, url = 'https://admin.sequencemath.example/admin/', clipboard = { writeText: vi.fn(async () => {}) } } = {}) {
  const d = new JSDOM(`<main>${sectionHtml}</main>`, { url }).window.document;
  const calls = [];
  const defaults = {
    admin_session_pilot_setting: () => ({ data: { enabled: true, revision: 2 } }),
    admin_session_pilot_queue: () => ({ data: { enabled: true, lesson_date: '2099-11-18', items: [item('가'), item('나')] } }),
    admin_session_pilot_metrics: () => ({ data: null }),
    admin_daily_report_queue_status: () => ({ data: [
      { checkin_id: C.가, message_id: M.가, status: 'approved', revision: 2, dry_run: false },
      { checkin_id: C.나, message_id: M.나, status: 'approved', revision: 2, dry_run: false },
    ] }),
    admin_create_or_get_daily_report_draft: (args) => ({ data: report(args.p_checkin_id) }),
    admin_daily_report_preview: (args) => {
      const r = report(C[Object.keys(M).find((k) => M[k] === args.p_message_id)]);
      return { data: { message_id: r.message_id, checkin_id: r.checkin_id, student_label: r.student_label, recipient_label: r.recipient_label,
        recipient_phone_last4: r.recipient_phone_last4, recipient_ready: true, rendered_body: r.rendered_body, revision: r.revision, body_hash: r.body_hash,
        status: r.status, template_approved: true, source_changed: false, dry_run_expected: true } };
    },
    admin_publish_daily_report: (args) => ({ data: { result: 'published', message_id: args.p_message_id, status: 'queued', revision: args.p_expected_revision, body_hash: args.p_expected_body_hash, dry_run_expected: true } }),
    admin_issue_daily_report_share: () => ({ data: { token: TOKEN, expires_at: EXPIRES } }),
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
  Object.defineProperty(d.defaultView.navigator, 'clipboard', { value: clipboard, configurable: true });
  const current = { value: true };
  const generation = { value: 0 };
  let n = 0;
  const pilot = bindSessionPilotAdmin(d, { client, isCurrent: () => current.value, getGeneration: () => generation.value, newRequestId: () => `rid-${++n}`, now: () => NOW });
  const $ = (id) => d.getElementById(id);
  return { d, $, client, calls, pilot, current, generation, clipboard };
}
const cardOf = (d, name) => [...d.querySelectorAll('#sessionPilotQueue > li')].find((li) => li.dataset.studentName === name);
const click = (el) => el.dispatchEvent(new el.ownerDocument.defaultView.MouseEvent('click', { bubbles: true }));
const named = (calls, fn) => calls.filter(([f]) => f === fn);
async function openReport(ctx, name) {
  await ctx.pilot.refresh();
  click(cardOf(ctx.d, name).querySelector('.session-pilot-report'));
  await flush();
}
async function issueNow(ctx) { click(ctx.$('dailyReportShareCreate')); await flush(); }

describe('share response and link helpers', () => {
  it('accepts exactly { token, expires_at } within 14 days and a well-formed token', () => {
    expect(isShareIssueResponse({ token: TOKEN, expires_at: EXPIRES }, NOW)).toBe(true);
    expect(isShareIssueResponse({ token: TOKEN, expires_at: '2099-11-18T09:00:00Z' }, NOW)).toBe(true);
    for (const bad of [
      null, [], { token: TOKEN }, { expires_at: EXPIRES }, { token: TOKEN, expires_at: EXPIRES, share_id: 'x' }, { token: TOKEN, expires_at: EXPIRES, message_id: M.가 },
      { token: TOKEN + '=', expires_at: EXPIRES }, { token: TOKEN.slice(0, 42), expires_at: EXPIRES }, { token: TOKEN.slice(0, 42) + 'B', expires_at: EXPIRES },
      { token: TOKEN.slice(0, 10) + '+' + TOKEN.slice(11), expires_at: EXPIRES }, { token: ' ' + TOKEN, expires_at: EXPIRES }, { token: 7, expires_at: EXPIRES },
      { token: TOKEN, expires_at: 'later' }, { token: TOKEN, expires_at: '2099-11-18T07:59:59Z' }, { token: TOKEN, expires_at: '2099-12-03T08:00:00Z' },
      { token: TOKEN, expires_at: 1 },
    ]) expect([bad, isShareIssueResponse(bad, NOW)]).toEqual([bad, false]);
  });

  it('builds the link from the browser origin only, URL-encoded, with no message or student identifiers', () => {
    expect(shareLink('https://sequencemath.co.kr', TOKEN)).toBe(`https://sequencemath.co.kr/report/#access=${TOKEN}`);
    for (const origin of ['null', '', undefined, 'https://evil.example/path', 'javascript:alert(1)', 'https://a b']) expect(shareLink(origin, TOKEN)).toBeNull();
    expect(shareLink('https://sequencemath.co.kr', 'not-a-token')).toBeNull();
  });

  it('recognizes only the exact missing share RPC', () => {
    for (const fn of SHARE_FUNCTIONS) expect(isShareBackendMissing({ code: 'PGRST202', message: `Could not find the function public.${fn}(p_message_id) in the schema cache` })).toBe(true);
    expect(isShareBackendMissing({ code: 'PGRST202', message: 'Could not find the function public.admin_issue_daily_report_share_v2(p_message_id)' })).toBe(false);
    expect(isShareBackendMissing({ code: '42501', message: 'permission denied for function admin_issue_daily_report_share' })).toBe(false);
    expect(isShareBackendMissing(new TypeError('Failed to fetch'))).toBe(false);
  });
});

describe('admin share link workbench', () => {
  it('enables the button only for approved-or-later reports with an exact revision/hash', async () => {
    for (const [status, enabled] of [['draft', false], ['approved', true], ['queued', true], ['sent', true], ['delivered', true], ['failed', true], ['cancelled', false]]) {
      const ctx = setup({ handlers: { admin_create_or_get_daily_report_draft: (args) => ({ data: report(args.p_checkin_id, { status, dry_run_expected: true }) }) } });
      await openReport(ctx, '가');
      expect([status, ctx.$('dailyReportShareCreate').disabled]).toEqual([status, !enabled]);
      click(ctx.$('dailyReportShareCreate'));
      await flush();
      expect([status, named(ctx.calls, 'admin_issue_daily_report_share').length]).toEqual([status, enabled ? 1 : 0]);
    }
  });

  it('issues for exactly the loaded message/revision/hash and shows only expiry plus a copy button', async () => {
    const ctx = setup();
    await openReport(ctx, '가');
    expect(ctx.$('dailyReportShareResult').hidden).toBe(true);
    await issueNow(ctx);
    expect(named(ctx.calls, 'admin_issue_daily_report_share')).toEqual([['admin_issue_daily_report_share', { p_message_id: M.가, p_expected_revision: 2, p_expected_body_hash: H.h2 }]]);
    expect(ctx.$('dailyReportShareResult').hidden).toBe(false);
    expect(ctx.$('dailyReportShareExpiry').textContent).toBe('만료: 2099년 12월 2일 17:00 (KST) · 다시 만들면 이전 링크는 폐기됩니다.');
    expect(ctx.$('dailyReportResult').textContent).toContain('dry-run · 실제 발송 아님');
    // The link is not printed on screen.
    expect(ctx.d.body.textContent).not.toContain(TOKEN);
    expect(ctx.$('dailyReportShareFallback').hidden).toBe(true);
    click(ctx.$('dailyReportShareCopy'));
    await flush();
    expect(ctx.clipboard.writeText).toHaveBeenCalledWith(`https://admin.sequencemath.example/report/#access=${TOKEN}`);
    expect(ctx.$('dailyReportResult').textContent).toBe('링크를 복사했습니다. 보호자에게 직접 전달해 주세요 (자동 발송 없음).');
    // Issuing a link never publishes or sends.
    expect(named(ctx.calls, 'admin_publish_daily_report')).toHaveLength(0);
    // The share result stays out of the URL.
    expect(ctx.d.defaultView.location.href).toBe('https://admin.sequencemath.example/admin/');
  });

  it('falls back to a selectable input when the clipboard is unavailable or refuses', async () => {
    for (const clipboard of [null, { writeText: vi.fn(async () => { throw new Error('denied'); }) }]) {
      const ctx = setup({ clipboard });
      await openReport(ctx, '가');
      await issueNow(ctx);
      click(ctx.$('dailyReportShareCopy'));
      await flush();
      const input = ctx.$('dailyReportShareInput');
      expect(ctx.$('dailyReportShareFallback').hidden).toBe(false);
      expect(input.value).toBe(`https://admin.sequencemath.example/report/#access=${TOKEN}`);
      expect(input.readOnly).toBe(true);
      expect(ctx.d.activeElement).toBe(input);
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe(input.value.length);
      expect(ctx.$('dailyReportShareFallback').tagName).toBe('LABEL');
      expect(ctx.$('dailyReportResult').textContent).toContain('자동 복사가 되지 않았습니다');
    }
  });

  const MALFORMED = {
    'extra id': { token: TOKEN, expires_at: EXPIRES, share_id: '00000000-0000-4000-8000-000000000999' },
    'bad token': { token: TOKEN + '=', expires_at: EXPIRES },
    'past expiry': { token: TOKEN, expires_at: '2099-11-01T00:00:00Z' },
    'too long expiry': { token: TOKEN, expires_at: '2099-12-31T00:00:00Z' },
    'null': null,
    'array': [TOKEN],
  };
  for (const [name, data] of Object.entries(MALFORMED)) {
    it(`fails closed on a malformed issue response: ${name}`, async () => {
      const ctx = setup({ handlers: { admin_issue_daily_report_share: () => ({ data }) } });
      await openReport(ctx, '가');
      await issueNow(ctx);
      expect(ctx.$('dailyReportShareResult').hidden).toBe(true);
      expect(ctx.$('dailyReportShareCopy').disabled).toBe(true);
      expect(ctx.$('dailyReportResult').textContent).toBe('보호 링크 응답을 확인하지 못했습니다. 이전 링크는 폐기되었을 수 있으니 다시 만들어 주세요.');
      click(ctx.$('dailyReportShareCopy'));
      await flush();
      expect(ctx.clipboard.writeText).not.toHaveBeenCalled();
    });
  }

  it('refuses to assemble a link on an opaque origin', async () => {
    const ctx = setup({ url: 'about:blank' });
    await openReport(ctx, '가');
    await issueNow(ctx);
    expect(ctx.$('dailyReportShareResult').hidden).toBe(true);
    expect(ctx.$('dailyReportResult').textContent).toContain('보호 링크 응답을 확인하지 못했습니다');
  });

  it('reports server refusals and keeps a missing backend distinct from permission errors', async () => {
    const cases = [
      [{ error: { code: '40001', message: 'daily report revision changed' } }, '보호 링크를 만들지 못했습니다: 다른 사용자가 먼저 변경했습니다. 최신 상태를 확인해 주세요.'],
      [{ error: { code: '23514', message: 'approved daily report required' } }, '보호 링크를 만들지 못했습니다: 승인된 리포트만 보호 링크를 만들 수 있습니다.'],
      [{ error: { code: '42501', message: 'admin required' } }, '보호 링크를 만들지 못했습니다: admin required'],
      [{ error: { code: 'PGRST202', message: 'Could not find the function public.admin_issue_daily_report_share(p_expected_body_hash, p_expected_revision, p_message_id) in the schema cache' } }, '보호 링크 DB 적용 전입니다. 리포트 승인·발행은 그대로 사용할 수 있습니다.'],
    ];
    for (const [response, copy] of cases) {
      const ctx = setup({ handlers: { admin_issue_daily_report_share: () => response } });
      await openReport(ctx, '가');
      await issueNow(ctx);
      expect(ctx.$('dailyReportResult').textContent).toBe(copy);
      expect(ctx.$('dailyReportShareResult').hidden).toBe(true);
    }
  });

  it('blocks issuing after a preview that disagrees with the loaded report', async () => {
    const ctx = setup({ handlers: { admin_daily_report_preview: (args) => ({ data: { message_id: args.p_message_id, checkin_id: C.가, student_label: '가', recipient_label: '보호자', recipient_phone_last4: '5432',
      recipient_ready: true, rendered_body: '다른 본문', revision: 3, body_hash: '3'.repeat(64), status: 'approved', template_approved: true, source_changed: false, dry_run_expected: true } }) } });
    await openReport(ctx, '가');
    expect(ctx.$('dailyReportShareCreate').disabled).toBe(false);
    click(ctx.$('dailyReportPreviewOpen'));
    await flush();
    expect(ctx.$('dailyReportShareCreate').disabled).toBe(true);
    click(ctx.$('dailyReportPreviewClose'));
    expect(ctx.$('dailyReportShareCreate').disabled).toBe(true);
    click(ctx.$('dailyReportShareCreate'));
    await flush();
    expect(named(ctx.calls, 'admin_issue_daily_report_share')).toHaveLength(0);
  });

  it('drops a late issue response after switching reports, closing, or leaving the screen', async () => {
    const slow = deferred();
    const ctx = setup({ handlers: { admin_issue_daily_report_share: [() => slow.promise, () => ({ data: { token: TOKEN2, expires_at: EXPIRES } })] } });
    await openReport(ctx, '가');
    click(ctx.$('dailyReportShareCreate'));
    click(cardOf(ctx.d, '나').querySelector('.session-pilot-report'));
    await flush();
    slow.resolve({ data: { token: TOKEN, expires_at: EXPIRES } });
    await flush();
    expect(ctx.$('dailyReportTitle').textContent).toContain('나');
    expect(ctx.$('dailyReportShareResult').hidden).toBe(true);
    expect(ctx.$('dailyReportResult').textContent).toBe('');
    // The new selection issues for its own message.
    await issueNow(ctx);
    expect(named(ctx.calls, 'admin_issue_daily_report_share').at(-1)[1]).toEqual({ p_message_id: M.나, p_expected_revision: 2, p_expected_body_hash: H.h2 });
    click(ctx.$('dailyReportShareCopy'));
    await flush();
    expect(ctx.clipboard.writeText).toHaveBeenLastCalledWith(`https://admin.sequencemath.example/report/#access=${TOKEN2}`);

    const slow2 = deferred();
    const closing = setup({ handlers: { admin_issue_daily_report_share: () => slow2.promise } });
    await openReport(closing, '가');
    click(closing.$('dailyReportShareCreate'));
    click(closing.$('dailyReportClose'));
    slow2.resolve({ data: { token: TOKEN, expires_at: EXPIRES } });
    await flush();
    expect(closing.$('dailyReportShareResult').hidden).toBe(true);
    expect(closing.$('dailyReportShareInput').value).toBe('');

    const slow3 = deferred();
    const leaving = setup({ handlers: { admin_issue_daily_report_share: () => slow3.promise } });
    await openReport(leaving, '가');
    click(leaving.$('dailyReportShareCreate'));
    leaving.generation.value += 1;
    slow3.resolve({ data: { token: TOKEN, expires_at: EXPIRES } });
    await flush();
    expect(leaving.$('dailyReportShareResult').hidden).toBe(true);
  });

  it('closing the report forgets the link; reopening requires a new issue', async () => {
    const ctx = setup();
    await openReport(ctx, '가');
    await issueNow(ctx);
    expect(ctx.$('dailyReportShareResult').hidden).toBe(false);
    click(ctx.$('dailyReportClose'));
    click(cardOf(ctx.d, '가').querySelector('.session-pilot-report'));
    await flush();
    expect(ctx.$('dailyReportShareResult').hidden).toBe(true);
    expect(ctx.$('dailyReportShareCopy').disabled).toBe(true);
  });

  it('keeps publication dry-run and the share copy explicit about not sending', async () => {
    const ctx = setup();
    await openReport(ctx, '가');
    click(ctx.$('dailyReportPublish'));
    await flush();
    expect(ctx.$('dailyReportResult').textContent).toContain('dry-run · 실제 발송 아님');
    expect(ctx.$('dailyReportShareCreate').disabled).toBe(false);
    await issueNow(ctx);
    expect(named(ctx.calls, 'admin_issue_daily_report_share')[0][1]).toEqual({ p_message_id: M.가, p_expected_revision: 2, p_expected_body_hash: H.h2 });
    const share = ctx.$('dailyReportShare').textContent;
    expect(share).toContain('발송되지 않습니다');
    expect(share).toContain('다시 만들면 이전 링크는 폐기됩니다');
    const source = ['src/portal/daily-report-admin.js', 'src/portal/daily-report.js'].map((p) => readFileSync(resolve(root, p), 'utf8')).join('\n');
    for (const banned of ['fetch(', 'solapi', 'Solapi', 'functions/v1', 'innerHTML', 'sequencemath.co.kr', 'localStorage', 'sessionStorage']) expect([banned, source.includes(banned)]).toEqual([banned, false]);
  });
});
