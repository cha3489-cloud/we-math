// @vitest-environment jsdom
// 미답변 질문: Home count ↔ inbox list agreement for every size, through the real admin.js.
// Rows live in PGlite (full migration chain); the canonical count is the real
// admin_home_snapshot_v1. The legacy fallback (a database without that RPC) must count the very
// same population the inbox lists: the declared account bridge, test-linked questions excluded,
// every open row reached by a complete keyset scan (no 100-row cap, no head count).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminAuthMock, adminClientMock, bootAdmin, flushAdmin } from './helpers/admin-app-harness.js';
import { ADMIN, createOpsDb, OPS_MIGRATIONS, pgliteAssets } from './helpers/ops-db.js';

vi.mock('../src/portal/client.js', async () => (await import('./helpers/admin-app-harness.js')).adminClientMock());
vi.mock('../src/auth.js', async () => (await import('./helpers/admin-app-harness.js')).adminAuthMock());
void adminClientMock; void adminAuthMock;

let db;
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
const raw = async (sql, params = []) => {
  await db.exec(`set session_replication_role = replica`);
  try { return (await db.query(sql, params)).rows; } finally { await db.exec(`set session_replication_role = origin`); }
};
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let seq = 0;
async function profile(name, { suspended = false } = {}) {
  const id = uuid(800000 + (seq += 1));
  await db.query(`insert into public.profiles (id, name, suspended_at) values ($1, $2, $3)`, [id, name, suspended ? '2026-01-01T00:00:00Z' : null]);
  return id;
}
const student = async (name, { test = false, account = null } = {}) => (await raw(`insert into public.students (name, status, is_test_data, account_profile_id, created_by, updated_by)
  values ($1, 'active', $2, $3, $4, $4) returning id`, [name, test, account, ADMIN]))[0].id;
// count questions for one profile, all created at `at` (a created_at tie) unless `at` is null.
const questions = (profileId, prefix, count, { status = 'open', at = null } = {}) => raw(`insert into public.questions (student_id, category, body, status, created_at)
  select $1, '기타', $2 || '-' || n, $3::public.question_status, coalesce($4::timestamptz, timestamptz '2026-11-01T00:00:00Z' + n * interval '1 minute')
  from generate_series(1, $5::integer) n`, [profileId, prefix, status, at, count]);

const PROFILE_JSON = `jsonb_build_object('name', p.name, 'suspended_at', p.suspended_at,
  'students', (select jsonb_build_object('id', st.id, 'is_test_data', st.is_test_data) from public.students st where st.account_profile_id = p.id))`;
const questionRows = async () => (await all(`select jsonb_build_object('id', q.id, 'student_id', q.student_id, 'category', q.category, 'body', q.body,
    'status', q.status, 'created_at', q.created_at, 'answer_body', q.answer_body, 'answered_at', q.answered_at, 'answer_file_paths', '[]'::jsonb,
    'profiles', ${PROFILE_JSON}, 'assignments', null) as r
  from public.questions q join public.profiles p on p.id = q.student_id order by q.id::text`)).map((row) => row.r);
// The Home population in display order (oldest first, id breaks a created_at tie).
const expectedOpenBodies = async () => (await all(`select q.body from public.questions q
  left join public.students st on st.account_profile_id = q.student_id
  where q.status = 'open' and coalesce(st.is_test_data, false) = false order by q.created_at, q.id`)).map((row) => row.body);

// PostgREST-like serving of eq / gt / order / limit / range and head counts.
function serve(rows, q) {
  let out = rows.filter((row) => q.filters.every(([op, column, value]) => {
    if (op === 'eq') return row[column] === value;
    if (op === 'gt') return String(row[column]) > String(value);
    return true;
  }));
  for (const [op, column, options = {}] of q.filters.filter(([op]) => op === 'order').reverse()) {
    void op;
    out = [...out].sort((a, b) => (String(a[column]) < String(b[column]) ? -1 : String(a[column]) > String(b[column]) ? 1 : 0) * (options.ascending === false ? -1 : 1));
  }
  const range = q.filters.find(([op]) => op === 'range');
  if (range) out = out.slice(range[1], range[2] + 1);
  const limit = q.filters.find(([op]) => op === 'limit');
  if (limit) out = out.slice(0, limit[1]);
  if (q.head) return { data: null, count: out.length, error: null };
  return { data: out.map((row) => structuredClone(row)), error: null };
}

let tables;
async function boot({ canonical = true, questionsHandler = null, mutate = (rows) => rows } = {}) {
  return bootAdmin({ configure: (fake) => {
    fake.tableHandlers.questions = questionsHandler || ((q) => serve(mutate(tables.questions), q));
    fake.tableHandlers.assignments = (q) => serve([], q);
    if (canonical) {
      fake.rpcHandlers.admin_home_snapshot_v1 = async () => ({ data: (await one(`select private.admin_home_snapshot_for(now()) as v`)).v, error: null });
    }
  } });
}
const homeAction = (key) => document.querySelector(`[data-home-action="${key}"]`);
const homeCount = (key) => {
  const node = homeAction(key).querySelector('.home-action-count');
  return node ? Number(node.textContent.replace('건', '')) : null;
};
async function openInbox() {
  homeAction('questions').querySelector('button').click();
  await flushAdmin(80);
}
const realBodies = () => [...document.querySelectorAll('#questionsList article:not(.question-test)')].map((card) => card.querySelector('p:not(.meta)').textContent);
const testBodies = () => [...document.querySelectorAll('#questionsList article.question-test')].map((card) => card.querySelector('p:not(.meta)').textContent);
const listQueries = (fake) => fake.queries.filter((q) => q.table === 'questions' && !q.head && String(q.select).includes('body'));
const ids = {};

beforeAll(async () => {
  db = await createOpsDb(OPS_MIGRATIONS, { supabaseDefaultPrivileges: true, pglite: await pgliteAssets() });
  ids.pR = await profile('실학생');
  ids.pU = await profile('계정만');
  ids.pT = await profile('가상계정');
  ids.pS = await profile('정지계정', { suspended: true });
  await student('실학생', { account: ids.pR });
  await student('가상학생', { test: true, account: ids.pT });
  await student('정지학생', { account: ids.pS });
  tables = { questions: await questionRows() };
}, 180_000);
afterAll(async () => { if (db) await db.close(); db = null; });

describe('미답변 질문 with no open questions', () => {
  it('canonical and legacy Home both say 완료 and the inbox is provably empty', async () => {
    for (const canonical of [true, false]) {
      await boot({ canonical });
      expect(homeAction('questions').dataset.state, String(canonical)).toBe('done');
      document.querySelector('#adminSidebar [data-admin-view="questions"]').click();
      await flushAdmin(60);
      expect(realBodies()).toEqual([]);
      expect(document.getElementById('questionsEmpty').hidden).toBe(false);
    }
  });
});

describe('미답변 질문 beyond 100 rows, created_at ties, test-linked and suspended accounts', () => {
  beforeAll(async () => {
    await questions(ids.pR, 'R', 140, { at: '2026-12-01T00:00:00Z' }); // one created_at for all: a 140-way tie
    await questions(ids.pU, 'U', 5);
    await questions(ids.pS, 'S', 3); // suspended: still in the open-question population
    await questions(ids.pT, 'T', 7); // test-linked: listed apart, not counted
    await questions(ids.pR, 'A', 2, { status: 'answered' });
    tables = { questions: await questionRows() };
  }, 60_000);

  it('canonical Home → the inbox lists every counted question, oldest first, ties by id, test rows apart', async () => {
    const { fake } = await boot();
    const expected = await expectedOpenBodies();
    expect(expected).toHaveLength(148);
    expect(homeCount('questions')).toBe(148);
    await openInbox();
    expect(realBodies()).toEqual(expected);
    expect(testBodies()).toHaveLength(7);
    // A complete unique-id keyset scan: ordered by id, advanced by gt(id), never an offset or a 100 cap.
    const pages = listQueries(fake);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    for (const q of pages) {
      expect(q.filters).toContainEqual(['order', 'id']);
      expect(q.filters.some(([op]) => op === 'range')).toBe(false);
      expect(q.filters.find(([op]) => op === 'limit')?.[1]).toBeGreaterThan(100);
    }
  });

  it('legacy Home (RPC not deployed) counts exactly the population the inbox lists', async () => {
    await boot({ canonical: false });
    expect(homeCount('questions')).toBe(148);
    await openInbox();
    expect(realBodies()).toHaveLength(148);
  });

  it('legacy Home leaves test-linked questions out of the count, like the inbox', async () => {
    await boot({ canonical: false, mutate: (rows) => rows.filter((row) => row.student_id === ids.pT) });
    expect(homeAction('questions').dataset.state).toBe('done');
    await flushAdmin(10);
    document.querySelector('#adminSidebar [data-admin-view="questions"]').click();
    await flushAdmin(60);
    expect(realBodies()).toEqual([]);
    expect(testBodies()).toHaveLength(7);
  });

  it('legacy Home shows 확인 불가 (never a number or 완료) when one row cannot prove its account link', async () => {
    const dropLink = (rows) => rows.map((row) => (row.body === 'U-3' ? { ...row, profiles: { name: row.profiles.name, suspended_at: null } } : row));
    await boot({ canonical: false, mutate: dropLink });
    expect(homeAction('questions').dataset.state).toBe('invalid');
    expect(homeCount('questions')).toBe(null);
    expect(document.querySelector('[data-home-metric="questions"]').dataset.state).toBe('invalid');
  });

  it('legacy Home shows 확인 불가 when the relation itself is malformed (primitive profile)', async () => {
    const primitive = (rows) => rows.map((row) => (row.body === 'S-1' ? { ...row, profiles: '정지계정' } : row));
    await boot({ canonical: false, mutate: primitive });
    expect(homeAction('questions').dataset.state).toBe('invalid');
  });

  it('legacy Home shows 불러오지 못했습니다 on a permission error or a network failure, never 0 or a fallback', async () => {
    const denied = () => ({ data: null, count: null, error: { code: '42501', message: 'permission denied for table questions' } });
    await boot({ canonical: false, questionsHandler: denied });
    expect(homeAction('questions').dataset.state).toBe('error');
    expect(homeCount('questions')).toBe(null);
    await boot({ canonical: false, questionsHandler: () => Promise.reject(new TypeError('Failed to fetch')) });
    expect(homeAction('questions').dataset.state).toBe('error');
  });

  it('legacy Home fails closed when a later page breaks the keyset (repeated id)', async () => {
    let calls = 0;
    const repeating = (q) => {
      if (q.head) return serve(tables.questions, q);
      calls += 1;
      const page = serve(tables.questions, q);
      // Every later page starts again from an already-seen row.
      return calls > 1 && page.data.length ? { data: [tables.questions[0], ...page.data], error: null } : page;
    };
    await boot({ canonical: false, questionsHandler: repeating });
    expect(['error', 'invalid']).toContain(homeAction('questions').dataset.state);
    expect(homeCount('questions')).toBe(null);
  });
});
