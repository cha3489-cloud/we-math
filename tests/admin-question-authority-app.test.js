// @vitest-environment jsdom
// 학생 질문 inbox: a reload start or failure synchronously retires the previous cards and their
// answer/close controls, and every load is bound to the admin navigation that started it as well
// as to its own request generation. Stale cards can never answer or close a question.
import { describe, expect, it, vi } from 'vitest';
import { adminAuthMock, adminClientMock, bootAdmin, deferred, flushAdmin } from './helpers/admin-app-harness.js';

vi.mock('../src/portal/client.js', async () => (await import('./helpers/admin-app-harness.js')).adminClientMock());
vi.mock('../src/auth.js', async () => (await import('./helpers/admin-app-harness.js')).adminAuthMock());
void adminClientMock; void adminAuthMock;

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const question = (n, body) => ({
  id: uuid(3000 + n), student_id: uuid(200 + n), category: '기타', body, status: 'open', created_at: `2026-12-0${n}T01:00:00+00:00`,
  answer_body: null, answered_at: null, answer_file_paths: [], profiles: { name: `학생${n}`, suspended_at: null, students: null }, assignments: null,
});
const OLD = [question(1, '이전-1'), question(2, '이전-2')];
const NEW = [question(3, '새-3')];
function serve(rows, q) {
  const cursor = q.filters.find(([op, column]) => op === 'gt' && column === 'id');
  const out = rows.filter((row) => q.filters.every(([op, column, value]) => op !== 'eq' || row[column] === value))
    .filter((row) => !cursor || row.id > cursor[2]).sort((a, b) => (a.id < b.id ? -1 : 1));
  const limit = q.filters.find(([op]) => op === 'limit');
  return { data: (limit ? out.slice(0, limit[1]) : out).map((row) => structuredClone(row)), error: null };
}

// The inbox's first page can be held; later pages and other reads are served from `rows`.
async function boot() {
  const control = { rows: OLD, hold: false, held: [] };
  const booted = await bootAdmin({ configure: (fake) => {
    // Home stays on a visible canonical error, so the only question reads are the inbox's.
    fake.rpcHandlers.admin_home_snapshot_v1 = () => ({ data: null, error: { code: '42501', message: 'permission denied' } });
    fake.tableHandlers.questions = (q) => {
      const firstPage = !q.head && String(q.select).includes('category') && !q.filters.some(([op]) => op === 'gt');
      if (firstPage && control.hold) {
        control.hold = false;
        const gate = deferred();
        control.held.push({ q, ok: (rows) => gate.resolve(serve(rows, q)), fail: (message) => gate.resolve({ data: null, error: { code: '500', message } }) });
        return gate.promise;
      }
      return serve(control.rows, q);
    };
  } });
  return { ...booted, control };
}
const bodies = () => [...document.querySelectorAll('#questionsList article')].map((card) => card.querySelector('p:not(.meta)').textContent);
const buttons = () => [...document.querySelectorAll('#questionsList article button')];
const goQuestions = () => document.querySelector('#adminSidebar [data-admin-view="questions"]').click();
const goHome = () => document.getElementById('adminViewBack').click();
const rpcNames = (fake) => fake.rpcCalls.map(([name]) => name);
async function loaded() {
  const booted = await boot();
  goQuestions();
  await flushAdmin(60);
  expect(bodies()).toEqual(['이전-1', '이전-2']);
  return booted;
}
const reloadOpen = () => document.getElementById('questionShowOpen').click();

describe('current reload after a success', () => {
  it('retires the previous cards synchronously at start and shows a truthful loading state', async () => {
    const { control } = await loaded();
    control.hold = true;
    reloadOpen();
    expect(bodies()).toEqual([]);
    expect(document.getElementById('questionsEmpty').hidden).toBe(true);
    expect(document.getElementById('questionsPopulation').textContent).toContain('불러오는 중');
    await flushAdmin(10);
    control.held[0].ok(NEW);
    await flushAdmin(30);
    expect(bodies()).toEqual(['새-3']);
  });

  it('on failure shows the error, no cards, no empty state — never the previous list', async () => {
    const { control } = await loaded();
    control.hold = true;
    reloadOpen();
    await flushAdmin(10);
    control.held[0].fail('network down');
    await flushAdmin(30);
    expect(bodies()).toEqual([]);
    expect(document.getElementById('questionsError').textContent).toContain('network down');
    expect(document.getElementById('questionsEmpty').hidden).toBe(true);
  });

  it('stale cards cannot answer or close, during the reload or after it failed', async () => {
    const { fake, control } = await loaded();
    const [close, answer] = buttons();
    const textarea = document.querySelector('#questionsList article textarea');
    textarea.value = '답변입니다';
    textarea.dispatchEvent(new Event('input'));
    control.hold = true;
    reloadOpen();
    close.click();
    answer.click();
    await flushAdmin(10);
    control.held[0].fail('boom');
    await flushAdmin(30);
    close.click();
    answer.click();
    await flushAdmin(30);
    expect(rpcNames(fake)).not.toContain('close_question');
    expect(rpcNames(fake)).not.toContain('answer_question');
  });
});

describe('leaving the inbox retires its loads', () => {
  it('leave → old success does not publish into the inbox', async () => {
    const { control } = await boot();
    control.hold = true;
    goQuestions();
    await flushAdmin(10);
    goHome();
    await flushAdmin(30);
    control.held[0].ok(OLD);
    await flushAdmin(30);
    expect(bodies()).toEqual([]);
  });

  it('leave → return → old success is dropped; the return load publishes', async () => {
    const { control } = await boot();
    control.hold = true;
    goQuestions();
    await flushAdmin(10);
    goHome();
    await flushAdmin(30);
    control.hold = true;
    goQuestions();
    await flushAdmin(10);
    control.held[0].ok(OLD);
    await flushAdmin(30);
    expect(bodies()).toEqual([]);
    control.held[1].ok(NEW);
    await flushAdmin(30);
    expect(bodies()).toEqual(['새-3']);
  });

  it('leave → return → old error is dropped; the return load publishes', async () => {
    const { control } = await boot();
    control.hold = true;
    goQuestions();
    await flushAdmin(10);
    goHome();
    await flushAdmin(30);
    control.hold = true;
    goQuestions();
    await flushAdmin(10);
    control.held[0].fail('old failure');
    await flushAdmin(30);
    expect(document.getElementById('questionsError').textContent).toBe('');
    control.held[1].ok(NEW);
    await flushAdmin(30);
    expect(bodies()).toEqual(['새-3']);
    expect(document.getElementById('questionsError').textContent).toBe('');
  });

  it('a mutation that settles after leaving neither reloads nor renders the inbox', async () => {
    const { fake } = await loaded();
    const rpc = deferred();
    fake.rpcHandlers.close_question = () => rpc.promise;
    buttons()[0].click();
    await flushAdmin(5);
    goHome();
    await flushAdmin(30);
    const before = fake.queries.filter((q) => q.table === 'questions').length;
    rpc.resolve({ data: null, error: null });
    await flushAdmin(30);
    expect(fake.queries.filter((q) => q.table === 'questions').length).toBe(before);
    expect(bodies()).toEqual([]);
  });
});

describe('overlapping requests in one navigation', () => {
  it('the newest request wins whatever order responses arrive in', async () => {
    const { control } = await loaded();
    control.hold = true;
    reloadOpen();
    await flushAdmin(5);
    control.hold = true;
    reloadOpen();
    await flushAdmin(5);
    control.held[1].ok(NEW);
    await flushAdmin(30);
    expect(bodies()).toEqual(['새-3']);
    control.held[0].ok(OLD);
    await flushAdmin(30);
    expect(bodies()).toEqual(['새-3']);
  });

  it('an older failure after a newer success shows no error', async () => {
    const { control } = await loaded();
    control.hold = true;
    reloadOpen();
    await flushAdmin(5);
    control.hold = true;
    reloadOpen();
    await flushAdmin(5);
    control.held[1].ok(NEW);
    await flushAdmin(30);
    control.held[0].fail('late failure');
    await flushAdmin(30);
    expect(bodies()).toEqual(['새-3']);
    expect(document.getElementById('questionsError').textContent).toBe('');
  });
});
