import { describe, expect, it, vi } from 'vitest';
import {
  ADMIN_HOME_SNAPSHOT_METRIC_KEYS, ADMIN_HOME_SNAPSHOT_RPC, ADMIN_HOME_SNAPSHOT_VERSION, AdminHomeSnapshotContractError,
  createAdminHomeSnapshotRepository, isAdminHomeSnapshotMissing, parseAdminHomeSnapshot,
} from '../src/portal/admin-home-snapshot.js';

const ACCOUNT_LINKED = new Set(['assignments_principal_check', 'assignments_submitted', 'assignments_needs_revision', 'assignments_overdue', 'questions_open', 'students_needing_action']);
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const S1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

// A valid admin_home_snapshot.v1 payload exactly as PostgreSQL serialises it.
function validPayload(overrides = {}) {
  const counts = {
    students_active: [12, 1, null], students_paused: [2, 0, null], students_returning: [1, 0, null], students_withdrawn: [3, 1, null],
    sessions_today: [9, 1, null],
    attendance_missing_today: [3, 1, null], attendance_missing_older: [2, 1, null], attendance_missing: [5, 2, null],
    checkout_needed_today: [2, 0, null], checkout_needed_older: [1, 0, null], checkout_needed: [3, 0, null],
    assignments_principal_check: [3, 0, 0], assignments_submitted: [3, 1, 0], assignments_needs_revision: [1, 0, 0], assignments_overdue: [2, 0, 1],
    questions_open: [3, 1, 1], students_needing_action: [2, 1, 1],
    ...overrides.counts,
  };
  return {
    version: 'admin_home_snapshot.v1',
    generated_at: '2026-12-08T08:00:00.000000Z',
    as_of_day: '2026-12-08',
    metrics: ADMIN_HOME_SNAPSHOT_METRIC_KEYS.map((key) => ({ key, count: counts[key][0], excluded_test: counts[key][1], unlinked: counts[key][2] })),
    needs_action_students: [{ profile_id: P1, student_id: S1 }, { profile_id: P2, student_id: null }],
    ...overrides.top,
  };
}

describe('parseAdminHomeSnapshot — valid contract', () => {
  it('pins the contract identity: version string and the exact ordered metric keys', () => {
    expect(ADMIN_HOME_SNAPSHOT_VERSION).toBe('admin_home_snapshot.v1');
    expect(ADMIN_HOME_SNAPSHOT_METRIC_KEYS).toEqual([
      'students_active', 'students_paused', 'students_returning', 'students_withdrawn',
      'sessions_today',
      'attendance_missing_today', 'attendance_missing_older', 'attendance_missing',
      'checkout_needed_today', 'checkout_needed_older', 'checkout_needed',
      'assignments_principal_check', 'assignments_submitted', 'assignments_needs_revision', 'assignments_overdue',
      'questions_open', 'students_needing_action',
    ]);
  });

  it('normalises a valid payload into keyed metrics and identities', () => {
    const snap = parseAdminHomeSnapshot(validPayload());
    expect(snap.version).toBe('admin_home_snapshot.v1');
    expect(snap.generatedAt).toBe('2026-12-08T08:00:00.000000Z');
    expect(snap.asOfDay).toBe('2026-12-08');
    expect(snap.metrics.sessions_today).toEqual({ count: 9, excludedTest: 1, unlinked: null });
    expect(snap.metrics.assignments_overdue).toEqual({ count: 2, excludedTest: 0, unlinked: 1 });
    expect(Object.keys(snap.metrics)).toEqual(ADMIN_HOME_SNAPSHOT_METRIC_KEYS);
    expect(snap.needsActionStudents).toEqual([{ profileId: P1, studentId: S1 }, { profileId: P2, studentId: null }]);
    expect(Object.isFrozen(snap) && Object.isFrozen(snap.metrics) && Object.isFrozen(snap.metrics.sessions_today)).toBe(true);
  });

  it('accepts the all-zero empty academy', () => {
    const zero = Object.fromEntries(ADMIN_HOME_SNAPSHOT_METRIC_KEYS.map((key) => [key, [0, 0, ACCOUNT_LINKED.has(key) ? 0 : null]]));
    const snap = parseAdminHomeSnapshot(validPayload({ counts: zero, top: { needs_action_students: [] } }));
    expect(snap.metrics.students_needing_action).toEqual({ count: 0, excludedTest: 0, unlinked: 0 });
    expect(snap.needsActionStudents).toEqual([]);
  });
});

const rejects = (label, payload) => {
  let error = null;
  try { parseAdminHomeSnapshot(payload); } catch (caught) { error = caught; }
  expect(error, label).toBeInstanceOf(AdminHomeSnapshotContractError);
};
const omit = (object, key) => { const copy = { ...object }; delete copy[key]; return copy; };

describe('parseAdminHomeSnapshot — envelope, version and timestamps fail closed', () => {
  it('rejects non-objects and any missing or extra top-level key', () => {
    for (const value of [null, undefined, 0, '', 'ok', [], [validPayload()], true]) rejects(String(value), value);
    for (const key of ['version', 'generated_at', 'as_of_day', 'metrics', 'needs_action_students']) rejects(`missing ${key}`, omit(validPayload(), key));
    rejects('extra key', { ...validPayload(), student_names: [] });
    rejects('inherited prototype', Object.assign(Object.create({ injected: true }), validPayload()));
  });

  it('rejects other, older, newer or mixed versions instead of reading them as v1', () => {
    for (const version of ['admin_home_snapshot.v2', 'admin_home_snapshot.v0', 'ADMIN_HOME_SNAPSHOT.V1', 'admin_home_snapshot.v1 ', 1, null, '']) {
      rejects(String(version), validPayload({ top: { version } }));
    }
  });

  it('rejects malformed timestamps and an as_of_day that is not the KST day of generated_at', () => {
    for (const generated_at of [null, 0, '', 'now', '2026-12-08', '2026-12-08T08:00:00Z', '2026-12-08T08:00:00.000000+09:00', '2026-13-08T08:00:00.000000Z', '2026-02-30T08:00:00.000000Z']) {
      rejects(`generated_at ${generated_at}`, validPayload({ top: { generated_at } }));
    }
    for (const as_of_day of [null, '', '2026-12-8', '2026/12/08', '2026-02-30', '2026-12-07', '2026-12-09']) {
      rejects(`as_of_day ${as_of_day}`, validPayload({ top: { as_of_day } }));
    }
    // 15:00Z is already the next day in Seoul.
    expect(parseAdminHomeSnapshot(validPayload({ top: { generated_at: '2026-12-08T15:00:00.000000Z', as_of_day: '2026-12-09' } })).asOfDay).toBe('2026-12-09');
    rejects('UTC day instead of KST day', validPayload({ top: { generated_at: '2026-12-08T15:00:00.000000Z', as_of_day: '2026-12-08' } }));
  });
});

const withMetrics = (mutate) => { const payload = validPayload(); payload.metrics = mutate(payload.metrics.map((m) => ({ ...m }))); return payload; };
const at = (key) => ADMIN_HOME_SNAPSHOT_METRIC_KEYS.indexOf(key);

describe('parseAdminHomeSnapshot — metric identities and counts fail closed', () => {
  it('rejects a non-array, missing, extra, duplicate, unknown or reordered metric identity', () => {
    for (const metrics of [null, {}, 'metrics', 17]) rejects(`metrics ${metrics}`, validPayload({ top: { metrics } }));
    rejects('missing metric', withMetrics((m) => m.slice(1)));
    rejects('extra metric', withMetrics((m) => [...m, { key: 'revenue', count: 1, excluded_test: 0, unlinked: null }]));
    rejects('duplicate metric', withMetrics((m) => { m[1] = { ...m[0] }; return m; }));
    rejects('duplicate replaces last', withMetrics((m) => { m[16] = { ...m[15] }; return m; }));
    rejects('unknown key', withMetrics((m) => { m[0].key = 'students_enrolled'; return m; }));
    rejects('reordered', withMetrics((m) => [m[1], m[0], ...m.slice(2)]));
    rejects('null entry', withMetrics((m) => { m[3] = null; return m; }));
    rejects('array entry', withMetrics((m) => { m[3] = []; return m; }));
    rejects('extra field', withMetrics((m) => { m[4].student_name = 'x'; return m; }));
    rejects('missing field', withMetrics((m) => { delete m[4].excluded_test; return m; }));
  });

  it('rejects counts that are not non-negative safe integers', () => {
    for (const bad of [-1, 1.5, '3', null, undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, true]) {
      rejects(`count ${bad}`, withMetrics((m) => { m[at('students_paused')].count = bad; return m; }));
      rejects(`excluded_test ${bad}`, withMetrics((m) => { m[at('students_paused')].excluded_test = bad; return m; }));
    }
  });

  it('requires unlinked to be null for registry-keyed metrics and 0..count for account-linked ones', () => {
    rejects('registry metric with unlinked 0', withMetrics((m) => { m[at('sessions_today')].unlinked = 0; return m; }));
    rejects('account metric with null unlinked', withMetrics((m) => { m[at('questions_open')].unlinked = null; return m; }));
    rejects('unlinked above count', withMetrics((m) => { m[at('assignments_overdue')].unlinked = 3; return m; }));
    for (const bad of [-1, 0.5, '1', undefined]) rejects(`unlinked ${bad}`, withMetrics((m) => { m[at('assignments_overdue')].unlinked = bad; return m; }));
    expect(parseAdminHomeSnapshot(withMetrics((m) => { m[at('assignments_overdue')].unlinked = 2; return m; })).metrics.assignments_overdue.unlinked).toBe(2);
  });
});

describe('parseAdminHomeSnapshot — cross-field totals fail closed', () => {
  it('requires each attendance total to equal today + older for both real and excluded test rows', () => {
    rejects('missing count', validPayload({ counts: { attendance_missing: [4, 2, null] } }));
    rejects('missing test', validPayload({ counts: { attendance_missing: [5, 1, null] } }));
    rejects('checkout count', validPayload({ counts: { checkout_needed: [4, 0, null] } }));
    rejects('checkout test', validPayload({ counts: { checkout_needed: [3, 1, null] } }));
  });

  it('requires today\'s missing and checkout rows (disjoint statuses) to fit inside today\'s sessions', () => {
    rejects('missing > sessions', validPayload({ counts: { sessions_today: [2, 1, null] } }));
    rejects('missing + checkout > sessions', validPayload({ counts: { sessions_today: [4, 1, null] } }));
    rejects('test rows overflow', validPayload({ counts: { sessions_today: [9, 0, null] } }));
    expect(parseAdminHomeSnapshot(validPayload({ counts: { sessions_today: [5, 1, null] } })).metrics.sessions_today.count).toBe(5);
  });

  it('bounds students needing action by the work that can make a student need action', () => {
    const idle = { assignments_principal_check: [0, 0, 0], assignments_submitted: [0, 0, 0], assignments_needs_revision: [0, 0, 0], assignments_overdue: [0, 0, 0] };
    rejects('more students than work items', validPayload({ counts: { ...idle, questions_open: [1, 0, 0] } }));
    rejects('work but nobody needs action', validPayload({ counts: { students_needing_action: [0, 0, 0] }, top: { needs_action_students: [] } }));
  });

  // Each dimension (all real rows, excluded test rows, unlinked rows, linked = count − unlinked) is
  // its own population: a test (or unlinked, or linked) student needing action needs test (or
  // unlinked, or linked) work, and such work always makes such a student need action.
  it('applies the needing-action bounds to the excluded-test, unlinked and linked dimensions too', () => {
    rejects('test students without test work', validPayload({ counts: {
      assignments_submitted: [3, 0, 0], questions_open: [3, 0, 1], students_needing_action: [2, 1, 1],
    } }));
    rejects('test work without a test student', validPayload({ counts: { students_needing_action: [2, 0, 1] } }));
    rejects('unlinked students without unlinked work', validPayload({ counts: {
      assignments_overdue: [2, 0, 0], questions_open: [3, 1, 0], students_needing_action: [2, 1, 1],
    } }));
    rejects('unlinked work without an unlinked student', validPayload({
      counts: { students_needing_action: [2, 1, 0] },
      top: { needs_action_students: [{ profile_id: P1, student_id: S1 }, { profile_id: P2, student_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }] },
    }));
    // Every assignment/question is unlinked, yet one needing-action student is linked.
    rejects('linked student without linked work', validPayload({ counts: {
      assignments_principal_check: [0, 0, 0], assignments_submitted: [0, 1, 0], assignments_needs_revision: [0, 0, 0], assignments_overdue: [2, 0, 2],
      questions_open: [1, 1, 1], students_needing_action: [2, 1, 1],
    } }));
  });
});

describe('parseAdminHomeSnapshot — derived sums must stay safe integers', () => {
  const MAX = Number.MAX_SAFE_INTEGER;
  it('rejects learning work whose sum (assignments + questions) is not a safe integer', () => {
    rejects('work overflow', validPayload({ counts: { assignments_principal_check: [MAX, 0, 0] } }));
    rejects('work + questions overflow', validPayload({ counts: {
      assignments_principal_check: [MAX - 6, 0, 0], questions_open: [MAX, 1, 1],
    } }));
  });

  it('rejects the rendered sums (수정 대기 + 미제출 지연, excluded test students) when not safe integers', () => {
    rejects('revision + overdue overflow', validPayload({ counts: {
      assignments_principal_check: [0, 0, 0], assignments_submitted: [0, 1, 0], assignments_needs_revision: [MAX, 0, 0], assignments_overdue: [2, 0, 1],
      questions_open: [0, 1, 0],
    } }));
    rejects('excluded test students overflow', validPayload({ counts: { students_active: [12, MAX, null] } }));
  });
});

describe('parseAdminHomeSnapshot — student identities fail closed', () => {
  const withStudents = (needs_action_students) => validPayload({ top: { needs_action_students } });

  it('rejects malformed identity rows and non-canonical UUIDs', () => {
    for (const value of [null, {}, 'x']) rejects(`list ${value}`, withStudents(value));
    for (const row of [null, [], { profile_id: P2 }, { profile_id: P2, student_id: null, name: '김학생' },
      { profile_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'.toUpperCase(), student_id: null }, { profile_id: `{${P2}}`, student_id: null }, { profile_id: P2.slice(1), student_id: null },
      { profile_id: P2, student_id: '' }, { profile_id: P2, student_id: 'not-a-uuid' }, { profile_id: P2, student_id: undefined }, { profile_id: 42, student_id: null }]) {
      rejects(JSON.stringify(row), withStudents([{ profile_id: P1, student_id: S1 }, row]));
    }
  });

  it('rejects duplicate identities and any disagreement between the list and its metric', () => {
    rejects('duplicate profile', withStudents([{ profile_id: P1, student_id: S1 }, { profile_id: P1, student_id: null }]));
    rejects('two profiles one student', withStudents([{ profile_id: P1, student_id: S1 }, { profile_id: P2, student_id: S1 }]));
    rejects('list shorter than count', withStudents([{ profile_id: P2, student_id: null }]));
    rejects('unlinked mismatch', withStudents([{ profile_id: P1, student_id: S1 }, { profile_id: P2, student_id: '33333333-3333-4333-8333-333333333333' }]));
  });
});

describe('isAdminHomeSnapshotMissing — only the exact missing RPC on an old backend', () => {
  const err = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

  it('recognises PostgREST and PostgreSQL "function does not exist" for exactly public.admin_home_snapshot_v1', () => {
    expect(isAdminHomeSnapshotMissing(err('PGRST202', 'Could not find the function public.admin_home_snapshot_v1 without parameters in the schema cache'))).toBe(true);
    expect(isAdminHomeSnapshotMissing(err('42883', 'function public.admin_home_snapshot_v1() does not exist'))).toBe(true);
    expect(isAdminHomeSnapshotMissing({ code: 'PGRST202', message: 'Could not find the function public.admin_home_snapshot_v1' })).toBe(true);
  });

  it('never hides permission, network, malformed, internal-dependency or look-alike function errors', () => {
    const cases = [
      null, undefined, {}, 'PGRST202', new TypeError('Failed to fetch'),
      err('42501', 'admin required'),
      err('PGRST301', 'JWT expired'),
      err('PGRST203', 'Could not choose the best candidate function between: public.admin_home_snapshot_v1()'),
      err('42P01', 'relation "public.students" does not exist'),
      err('42883', 'function public.is_admin() does not exist'),
      err('PGRST202', 'Could not find the function public.admin_today_operations without parameters', { hint: 'Perhaps you meant to call the function public.admin_home_snapshot_v1' }),
      err('PGRST202', 'Could not find the function public.admin_home_snapshot_v10 without parameters'),
      err('PGRST202', 'Could not find the function public.admin_home_snapshot_v1_beta without parameters'),
      err('PGRST202', 'Could not find the function public.admin_home_snapshot_v1$shadow without parameters'),
      err('42883', 'function private.admin_home_snapshot_v1() does not exist'),
      err('42883', 'function xpublic.admin_home_snapshot_v1() does not exist'),
      err('42883', 'function public.admin_home_snapshot_v() does not exist'),
      err(undefined, 'Could not find the function public.admin_home_snapshot_v1'),
      { code: 'PGRST202', message: 42 },
      new AdminHomeSnapshotContractError('version'),
    ];
    for (const error of cases) expect(isAdminHomeSnapshotMissing(error), JSON.stringify(error?.message ?? error)).toBe(false);
  });
});

describe('createAdminHomeSnapshotRepository', () => {
  it('calls exactly the versioned RPC without parameters and returns the validated snapshot', async () => {
    const client = { rpc: vi.fn(async () => ({ data: validPayload(), error: null })) };
    const snap = await createAdminHomeSnapshotRepository(client).load();
    expect(client.rpc.mock.calls).toEqual([['admin_home_snapshot_v1']]);
    expect(ADMIN_HOME_SNAPSHOT_RPC).toBe('admin_home_snapshot_v1');
    expect(snap.metrics.sessions_today.count).toBe(9);
  });

  it('rethrows the original backend error untouched and turns a malformed body into a contract error', async () => {
    const backend = Object.assign(new Error('admin required'), { code: '42501' });
    await expect(createAdminHomeSnapshotRepository({ rpc: async () => ({ data: null, error: backend }) }).load()).rejects.toBe(backend);
    for (const data of [null, {}, { ...validPayload(), version: 'admin_home_snapshot.v2' }]) {
      await expect(createAdminHomeSnapshotRepository({ rpc: async () => ({ data, error: null }) }).load()).rejects.toBeInstanceOf(AdminHomeSnapshotContractError);
    }
  });
});
