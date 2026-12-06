import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { classifySharedReport, isShareToken, lessonDateText, mountGuardianReport, readAccessToken } from '../src/portal/guardian-report.js';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const html = read('report/index.html');
// Test fixture tokens only (well-formed shape, never issued by any database).
const TOKEN = 'Q2xhdWRlLXRlc3QtdG9rZW4tbm90LWEtc2VjcmV0LXg';
const OTHER = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const READY = Object.freeze({
  status: 'ready', student_display_name: '김하나', lesson_date: '2099-11-18',
  rendered_body: '[시퀀스 수학] 김하나 학생 11월 18일 수업 리포트\n- 오늘 진행: p.31까지', revision: 2, approved_at: '2099-11-18T09:00:00+00:00',
});
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

function setup({ hash = `#access=${TOKEN}`, read: readImpl = async () => ({ ...READY }) } = {}) {
  const dom = new JSDOM(html, { url: `https://sequencemath.example/report/${hash}` });
  const { window } = dom;
  const { document } = window;
  const replaceState = vi.fn(() => window.history.replaceState(null, '', window.location.pathname));
  const api = { read: vi.fn(readImpl) };
  const storage = { local: vi.spyOn(window.Storage.prototype, 'setItem') };
  const done = mountGuardianReport(document, { hash: window.location.hash, replaceState, api });
  const $ = (id) => document.getElementById(id);
  const visible = () => ['reportLoading', 'reportInvalid', 'reportError', 'reportView'].filter((id) => !$(id).hidden);
  return { window, document, $, api, replaceState, storage, done, visible };
}

describe('guardian share token parsing', () => {
  it('accepts only one well-formed base64url access token', () => {
    expect(isShareToken(TOKEN)).toBe(true);
    expect(readAccessToken(`#access=${TOKEN}`)).toBe(TOKEN);
    expect(readAccessToken(`#access=${encodeURIComponent(TOKEN)}&utm_source=kakao`)).toBe(TOKEN);
    for (const hash of [
      '', '#', `#token=${TOKEN}`, `#access=${TOKEN}&access=${OTHER}`, `#access=${TOKEN}%20`, `#access=%20${TOKEN}`, `#access=${TOKEN}=`,
      `#access=${TOKEN.slice(0, 42)}`, `#access=${TOKEN}A`, `#access=${TOKEN.slice(0, 42)}B`, `#access=${TOKEN.slice(0, 10)}%2B${TOKEN.slice(11)}`,
      `#access=${TOKEN.slice(0, 10)}%2F${TOKEN.slice(11)}`, `#access=${'a'.repeat(64)}`, `#access=${TOKEN}`.padEnd(300, 'x'), null, undefined,
    ]) expect([hash, readAccessToken(hash)]).toEqual([hash, null]);
  });

  it('classifies ready/unavailable by exact allowlist and everything else as malformed', () => {
    expect(classifySharedReport({ ...READY })).toBe('ready');
    expect(classifySharedReport({ status: 'unavailable' })).toBe('unavailable');
    for (const bad of [
      null, [], 'ready', { status: 'expired' }, { status: 'unavailable', reason: 'revoked' }, { ...READY, message_id: '00000000-0000-4000-8000-000000000001' },
      { ...READY, recipient_phone_last4: '5432' }, { ...READY, status: 'draft' }, { ...READY, rendered_body: '' }, { ...READY, rendered_body: 'x'.repeat(1001) },
      { ...READY, rendered_body: 7 }, { ...READY, revision: 0 }, { ...READY, revision: '2' }, { ...READY, lesson_date: '11/18' },
      { ...READY, approved_at: 'yesterday' }, { ...READY, student_display_name: '' }, { ...READY, student_display_name: 'x'.repeat(81) },
      (() => { const v = { ...READY }; delete v.approved_at; return v; })(),
    ]) expect([bad, classifySharedReport(bad)]).toEqual([bad, null]);
    expect(lessonDateText('2099-11-18')).toBe('2099년 11월 18일');
  });
});

describe('guardian report page', () => {
  it('removes the token from the address bar before the request and shows loading', async () => {
    const pending = deferred();
    const ctx = setup({ read: () => pending.promise });
    expect(ctx.replaceState).toHaveBeenCalledTimes(1);
    expect(ctx.window.location.hash).toBe('');
    expect(ctx.window.location.href).not.toContain(TOKEN);
    expect(ctx.replaceState.mock.invocationCallOrder[0]).toBeLessThan(ctx.api.read.mock.invocationCallOrder[0]);
    expect(ctx.api.read).toHaveBeenCalledWith(TOKEN);
    expect(ctx.visible()).toEqual(['reportLoading']);
    pending.resolve({ ...READY });
    await ctx.done;
  });

  it('renders the approved student name, lesson date and body as text only', async () => {
    const body = '<img src=x onerror="window.__xss=1">\n<script>window.__xss=2</script>\n두 번째 줄';
    const ctx = setup({ read: async () => ({ ...READY, rendered_body: body, student_display_name: '<b>김하나</b>' }) });
    await ctx.done;
    expect(ctx.visible()).toEqual(['reportView']);
    expect(ctx.$('reportBody').textContent).toBe(body);
    expect(ctx.$('reportBody').children).toHaveLength(0);
    expect(ctx.$('reportStudent').textContent).toBe('<b>김하나</b> 학생');
    expect(ctx.$('reportStudent').children).toHaveLength(0);
    expect(ctx.$('reportDate').textContent).toBe('2099년 11월 18일');
    expect(ctx.window.__xss).toBeUndefined();
    expect(ctx.document.querySelectorAll('#reportView img, #reportView script')).toHaveLength(0);
    // Nothing else from the response (revision, approval time) is printed.
    expect(ctx.$('reportView').textContent).not.toContain('2099-11-18T09:00');
  });

  it('never writes the token or report into web storage, cookies or the URL', async () => {
    const ctx = setup();
    await ctx.done;
    expect(ctx.storage.local).not.toHaveBeenCalled();
    expect(ctx.window.localStorage.length).toBe(0);
    expect(ctx.window.sessionStorage.length).toBe(0);
    expect(ctx.document.cookie).toBe('');
    expect(ctx.window.location.href).toBe('https://sequencemath.example/report/');
    expect(ctx.document.documentElement.outerHTML).not.toContain(TOKEN);
    const source = read('src/portal/guardian-report.js') + read('src/portal/guardian-report-main.js');
    for (const banned of ['localStorage', 'sessionStorage', 'document.cookie', 'innerHTML', 'insertAdjacentHTML', 'outerHTML']) {
      expect([banned, source.includes(banned)]).toEqual([banned, false]);
    }
  });

  it('shows one invalid state for unavailable, missing or malformed tokens without calling the API for a bad token', async () => {
    const unavailable = setup({ read: async () => ({ status: 'unavailable' }) });
    await unavailable.done;
    expect(unavailable.visible()).toEqual(['reportInvalid']);
    for (const hash of ['', `#access=${TOKEN}%20`, `#access=${TOKEN}&access=${OTHER}`]) {
      const ctx = setup({ hash });
      await ctx.done;
      expect(ctx.api.read).not.toHaveBeenCalled();
      expect(ctx.visible()).toEqual(['reportInvalid']);
      expect(ctx.replaceState).toHaveBeenCalledTimes(1);
    }
    expect(read('report/index.html')).not.toMatch(/만료되었습니다\.|회수|revoked/);
  });

  it('treats network errors and malformed responses as a retryable error, never rendering them', async () => {
    const thrown = setup({ read: async () => { throw new TypeError('Failed to fetch'); } });
    await thrown.done;
    expect(thrown.visible()).toEqual(['reportError']);
    const leaky = setup({ read: async () => ({ ...READY, recipient_phone_last4: '5432', rendered_body: 'LEAK-BODY' }) });
    await leaky.done;
    expect(leaky.visible()).toEqual(['reportError']);
    expect(leaky.document.body.textContent).not.toContain('LEAK-BODY');
    expect(leaky.document.body.textContent).not.toContain('5432');

    let n = 0;
    const retry = setup({ read: async () => { n += 1; if (n === 1) throw new Error('down'); return { ...READY }; } });
    await retry.done;
    expect(retry.visible()).toEqual(['reportError']);
    retry.$('reportRetry').click();
    await flush();
    expect(retry.api.read).toHaveBeenNthCalledWith(2, TOKEN);
    expect(retry.visible()).toEqual(['reportView']);
  });

  it('lets only the latest request update the screen', async () => {
    const first = deferred();
    const second = deferred();
    const queue = [first.promise, second.promise];
    const ctx = setup({ read: () => queue.shift() });
    first.reject(new Error('slow failure'));
    await flush();
    expect(ctx.visible()).toEqual(['reportError']);
    // Retry, then make a stale earlier response arrive afterwards.
    const third = deferred();
    queue.push(third.promise);
    ctx.$('reportRetry').click();
    ctx.$('reportRetry').disabled = false;
    ctx.$('reportRetry').click();
    second.resolve({ ...READY, rendered_body: 'STALE-BODY' });
    await flush();
    expect(ctx.$('reportBody').textContent).not.toContain('STALE-BODY');
    expect(ctx.visible()).toEqual(['reportLoading']);
    third.resolve({ ...READY, rendered_body: '최신 본문' });
    await flush();
    expect(ctx.$('reportBody').textContent).toBe('최신 본문');
  });
});

describe('guardian report route', () => {
  it('ships no-referrer, noindex and no external assets or analytics', () => {
    expect(html).toContain('<meta name=referrer content=no-referrer>');
    expect(html).toMatch(/<meta name=robots content='noindex, nofollow'>/);
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/gtag|googletagmanager|analytics|kakao|<link /i);
    expect(html).toContain('<script type=module src=/src/portal/guardian-report-main.js></script>');
    expect((html.match(/<script/g) || []).length).toBe(1);
    const main = read('src/portal/guardian-report-main.js');
    expect(main).toContain("from './supabase-config.js'");
    expect(main).not.toContain("from './client.js'");
    expect(main).toMatch(/persistSession: false/);
    expect(main).toMatch(/detectSessionInUrl: false/);
    expect(main).toContain("rpc('read_shared_daily_report', { p_token: token })");
    const css = read('src/portal/guardian-report.css');
    expect(css).not.toMatch(/https?:\/\//);
    expect(css).toMatch(/\.guardian-report\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/#reportRetry\s*\{[^}]*min-height:\s*48px/);
  });
});
