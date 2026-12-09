// Boots the real src/portal/admin.js inside the vitest jsdom environment with an in-memory
// Supabase double. Test files must declare `// @vitest-environment jsdom` and mock
// ../src/portal/client.js and ../src/auth.js through `adminClientMock` / `adminAuthMock` below.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { vi } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const adminHtml = readFileSync(resolve(root, 'admin/index.html'), 'utf8');

export const flushAdmin = async (rounds = 30) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setTimeout(r, 0));
};

export function deferred() {
  let resolveFn;
  let rejectFn;
  const promise = new Promise((res, rej) => { resolveFn = res; rejectFn = rej; });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

// Canonical learning-row ids: lowercase UUIDs, increasing in the order keys are first used, one
// namespace per kind (so fixture rows inserted in order are also in PostgREST id order).
export function uuidSequence(namespace) {
  const ids = new Map();
  return (key) => {
    if (!ids.has(key)) ids.set(key, `00000000-0000-4000-a${String(namespace).padStart(3, '0')}-${String(ids.size + 1).padStart(12, '0')}`);
    return ids.get(key);
  };
}
// Open questions in the shape admin.js selects (profile UUID + the declared registry link, unlinked).
const questionUuid = uuidSequence(900);
export const openQuestionRows = (count, prefix = '질문') => Array.from({ length: count }, (_, index) => ({
  id: questionUuid(`${prefix}-${index}`), student_id: questionUuid(`profile-${prefix}-${index}`), category: '기타', body: `${prefix} ${index + 1}`,
  status: 'open', created_at: `2026-12-0${(index % 8) + 1}T01:00:00+00:00`, answer_body: null, answered_at: null, answer_file_paths: [],
  profiles: { name: `학생${index + 1}`, suspended_at: null, students: null }, assignments: null,
}));

export const emptySnapshot = () => ({
  sessions: [], unresolved_sessions: [], failed_messages: [], draft_messages: [], makeup_drafts: [], queues: {},
});

// Query builder double: every chain method records its arguments; awaiting resolves through
// fake.respond(query), which tests may override per table.
export function createFakeSupabase() {
  const fake = {
    adminId: 'admin-1',
    tables: { assignments: [], students: [], questions: [] },
    rpcHandlers: {
      // Default: a database without the canonical home snapshot migration (old backend), so the
      // home uses its legacy loaders. Tests opt in to the canonical RPC by overriding this handler.
      admin_home_snapshot_v1: () => ({
        data: null,
        error: { code: 'PGRST202', message: 'Could not find the function public.admin_home_snapshot_v1 without parameters in the schema cache' },
      }),
      admin_today_operations: () => ({ data: emptySnapshot(), error: null }),
    },
    tableHandlers: {},
    signedUrl: (path) => ({ data: { signedUrl: `https://signed.test/${path}` }, error: null }),
    queries: [],
    rpcCalls: [],
    signedUrlCalls: [],
  };

  function defaultRespond(q) {
    if (q.table === 'user_roles' && q.single) return { data: { role: 'admin' }, error: null };
    if (q.table === 'user_roles') return { data: [{ user_id: fake.adminId, role: 'admin' }], error: null };
    if (q.table === 'profiles' && q.single) return { data: { name: '원장', must_change_pin: false }, error: null };
    if (q.table === 'review_internal_notes') return { data: null, error: null };
    if (q.table === 'review_events') return { data: null, error: null };
    const rows = fake.tables[q.table] || [];
    const cursor = q.filters.find(([op, column]) => op === 'gt' && column === 'id');
    let filtered = cursor ? rows.filter((row) => String(row.id) > String(cursor[2])) : rows;
    // Keyset reads (order by id) come back in id order, as PostgREST returns them.
    if (q.filters.some(([op, column]) => op === 'order' && column === 'id')) {
      filtered = [...filtered].sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
    }
    const limit = q.filters.find(([op]) => op === 'limit');
    if (limit) filtered = filtered.slice(0, limit[1]);
    return { data: filtered.map((row) => structuredClone(row)), count: filtered.length, error: null };
  }

  function builder(table) {
    const q = { table, filters: [], single: false, head: false, select: '', options: {} };
    const chain = {
      select(columns, options = {}) { q.select = columns; q.options = options; q.head = options.head === true; return chain; },
      single() { q.single = true; return chain; },
      maybeSingle() { q.single = true; return chain; },
      then(onFulfilled, onRejected) {
        fake.queries.push(q);
        const handler = fake.tableHandlers[table];
        const result = handler ? handler(q, defaultRespond) : defaultRespond(q);
        return Promise.resolve(result).then(onFulfilled, onRejected);
      },
    };
    for (const method of ['eq', 'gt', 'lt', 'gte', 'lte', 'neq', 'in', 'is', 'order', 'limit', 'range', 'insert', 'update', 'upsert', 'delete', 'or', 'filter', 'match', 'not']) {
      chain[method] = (...args) => { q.filters.push([method, ...args]); return chain; };
    }
    return chain;
  }

  fake.supabase = {
    from: (table) => builder(table),
    rpc: (name, args) => {
      fake.rpcCalls.push([name, args]);
      const handler = fake.rpcHandlers[name];
      return Promise.resolve(handler ? handler(args) : { data: null, error: null });
    },
    storage: {
      from: (bucket) => ({
        createSignedUrl: (path, ttl) => {
          fake.signedUrlCalls.push([bucket, path, ttl]);
          return Promise.resolve(fake.signedUrl(path));
        },
        remove: async () => ({ data: null, error: null }),
        upload: async () => ({ data: null, error: null }),
      }),
    },
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'token' } }, error: null }),
      getUser: async () => ({ data: { user: { id: fake.adminId } }, error: null }),
      signOut: async () => ({ error: null }),
    },
    channel: () => {
      const ch = { on: () => ch, subscribe: () => ch };
      return ch;
    },
    removeChannel: async () => 'ok',
  };
  return fake;
}

// Shared holder so the hoisted vi.mock factories always read the current test's double. It lives
// on globalThis because vi.resetModules() gives the mock factories a fresh copy of this module.
globalThis.__adminTestState ??= { fake: null };
export const adminTestState = globalThis.__adminTestState;

export function adminClientMock() {
  const supabase = new Proxy({}, { get: (_target, key) => adminTestState.fake.supabase[key] });
  return {
    supabase,
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_ANON_KEY: 'anon',
    // Tests may override fake.invoke(name, payload) per Edge Function call; default succeeds.
    invokeAuthenticated: (...args) => (adminTestState.fake.invoke ? adminTestState.fake.invoke(...args) : Promise.resolve({})),
    isMissingFeedbackSourceColumn: () => false,
    isMissingExplicitFeedbackRpc: () => false,
  };
}

export function adminAuthMock() {
  return {
    currentUserOrNull: async () => ({ id: adminTestState.fake.adminId }),
    signIn: async () => ({ user: { id: adminTestState.fake.adminId } }),
    signOut: async () => {},
  };
}

export async function bootAdmin({ mobile = false, configure = () => {} } = {}) {
  const fake = createFakeSupabase();
  configure(fake);
  adminTestState.fake = fake;
  vi.resetModules();
  document.documentElement.innerHTML = adminHtml.replace(/^<!doctype[^>]*>/i, '').replace(/<script[\s\S]*?<\/script>/gi, '');
  window.matchMedia = (query) => ({ media: query, matches: mobile, addEventListener() {}, removeEventListener() {} });
  window.scrollTo = () => {};
  Element.prototype.scrollIntoView = function scrollIntoView() { this.dataset.scrolledIntoView = 'true'; };
  await import('../../src/portal/admin.js');
  await flushAdmin();
  return { fake, document, byId: (id) => document.getElementById(id) };
}

export function sidebarItem(label) {
  return [...document.querySelectorAll('#adminSidebar nav button')].find((node) => node.textContent.trim().endsWith(label));
}
