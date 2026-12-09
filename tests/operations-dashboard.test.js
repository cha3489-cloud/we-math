import { describe, expect, it } from 'vitest';
import { buildOperationsBuckets, DASHBOARD_BUCKETS, createRefreshCoordinator } from '../src/portal/operations-dashboard.js';

const NOW = '2099-11-16T09:10:00.000Z';
const base = { session_status: 'scheduled', starts_at: '2099-11-16T07:00:00.000Z', ends_at: '2099-11-16T08:30:00.000Z', missing_after_minutes: 15, open_followups: [], exception: null, plan_status: null };
const row = (id, patch) => ({ ...base, attendance_id: id, student_name: '학생' + id, status: 'scheduled', checked_in_at: null, checked_out_at: null, ...patch });

const snapshot = {
  sessions: [
    row('a', { starts_at: '2099-11-16T10:00:00.000Z', ends_at: '2099-11-16T11:00:00.000Z' }),
    row('b'),
    row('c', { exception: { type: 'expected_late', status: 'active' } }),
    row('d', { status: 'present', checked_in_at: '2099-11-16T06:55:00.000Z', plan_status: 'published' }),
    row('e', { status: 'late', checked_in_at: '2099-11-16T07:05:00.000Z', checked_out_at: '2099-11-16T08:31:00.000Z', plan_status: 'draft' }),
    row('f', { status: 'absent' }),
    row('g', { status: 'present', checked_in_at: '2099-11-15T06:55:00.000Z', starts_at: '2099-11-15T07:00:00.000Z', ends_at: '2099-11-15T08:00:00.000Z', open_followups: ['checkout_needed'], plan_status: 'published' }),
    row('h', { session_status: 'cancelled' }),
  ],
  failed_messages: [
    { id: 'm1', manual_followup_at: null },
    { id: 'm2', manual_followup_at: '2099-11-16T08:00:00.000Z' },
  ],
  makeup_drafts: [
    { batch_id: 'k1', origin: 'planned_absence', status: 'draft' },
    { batch_id: 'k2', origin: 'absence', status: 'manual_followup' },
  ],
};

describe('today-first operations dashboard', () => {
  it('derives every count from exactly the list it shows', () => {
    const { counts, lists } = buildOperationsBuckets(snapshot, NOW);
    for (const key of DASHBOARD_BUCKETS) expect(counts[key]).toBe(lists[key].length);
    const ids = (key) => lists[key].map((r) => r.attendance_id || r.id || r.batch_id);
    expect(ids('scheduled')).toEqual(['a']);
    expect(ids('missing')).toEqual(['b']);
    expect(ids('planned_exceptions')).toEqual(['c']);
    expect(ids('present')).toEqual(['d', 'g']);
    expect(ids('late')).toEqual(['e']);
    expect(ids('absent')).toEqual(['f']);
    expect(ids('checkout_needed')).toEqual(['d', 'g']);
    expect(ids('plan_missing')).toEqual(['e']);
    expect(ids('message_failed')).toEqual(['m1']);
    expect(ids('planned_absence_drafts')).toEqual(['k1']);
    expect(ids('makeup_followup')).toEqual(['k2']);
  });
  it('treats malformed or empty snapshots as empty instead of failing', () => {
    const { counts } = buildOperationsBuckets(null, NOW);
    expect(Object.values(counts).every((n) => n === 0)).toBe(true);
    const { lists } = buildOperationsBuckets({ sessions: [null, 'x', { status: 'late' }], failed_messages: 'bad' }, NOW);
    expect(lists.late).toHaveLength(1);
    expect(lists.message_failed).toEqual([]);
  });
});

// Home counts exclude is_test_data students; the today-attendance destination must show the same
// population. Every row of a population-aware backend says whether it is test data, and the older
// aggregate carries the test subset of each bucket.
describe('today-first operations dashboard — test-data population', () => {
  const real = (id, patch) => row(id, { student_id: 's-' + id, is_test_data: false, ...patch });
  const test = (id, patch) => row(id, { student_id: 's-' + id, is_test_data: true, ...patch });
  const split = (patch = {}) => ({ total: 0, missing: 0, planned_exceptions: 0, present: 0, late: 0, absent: 0, checkout_needed: 0, plan_missing: 0, ...patch });
  const partitioned = () => ({
    sessions: [real('a'), test('t1'), test('t2', { status: 'present', checked_in_at: '2099-11-16T06:55:00.000Z' }), test('tc', { session_status: 'cancelled' })],
    unresolved_sessions: [real('o1', { starts_at: '2099-11-10T07:00:00.000Z', ends_at: '2099-11-10T08:00:00.000Z' }), test('o2', { starts_at: '2099-11-10T07:00:00.000Z', ends_at: '2099-11-10T08:00:00.000Z' })],
    // 5 older missing rows exist (2 loaded): 3 real, 2 test.
    queues: { unresolved_sessions: { ...split({ total: 6, missing: 5, present: 1, checkout_needed: 1, plan_missing: 1 }), excluded_test: split({ total: 2, missing: 2 }), has_more: true, next_cursor: 'c' } },
  });

  it('keeps test rows out of every operational bucket and counts only the real population', () => {
    const { counts, lists, population } = buildOperationsBuckets(partitioned(), NOW);
    expect(population).toBe('partitioned');
    expect(lists.missing.map((r) => r.attendance_id)).toEqual(['a', 'o1']);
    expect(counts.missing).toBe(1 + (5 - 2)); // today real + (older all − older test)
    expect(counts.present).toBe(0 + (1 - 0));
    expect(counts.checkout_needed).toBe(1);
    expect(lists.checkout_needed).toEqual([]);
    expect(lists.test_data.map((r) => r.attendance_id)).toEqual(['t1', 't2', 'o2']);
    expect(counts.test_data).toBe(2 + 2); // today non-cancelled test + older test total
  });

  it('keeps the legacy population (no test bucket) only for a backend that sends neither rows flags nor the split', () => {
    const { counts, lists, population } = buildOperationsBuckets(snapshot, NOW);
    expect(population).toBe('legacy');
    expect(counts.test_data).toBe(0);
    expect(lists.test_data).toEqual([]);
    expect(counts.missing).toBe(1);
  });

  it('fails closed when the population source is partial or malformed: no session count is shown', () => {
    const broken = [
      { ...partitioned(), queues: {} }, // flagged rows but missing complete population-aware aggregate
      { ...partitioned(), queues: { unresolved_sessions: { ...partitioned().queues.unresolved_sessions, total: Number.MAX_SAFE_INTEGER + 1 } } }, // unsafe all-population integer
      { ...partitioned(), queues: { unresolved_sessions: { ...partitioned().queues.unresolved_sessions, excluded_test: split({ total: Number.MAX_SAFE_INTEGER + 1 }) } } }, // unsafe excluded integer
      { ...partitioned(), sessions: [real('a'), row('x')] }, // a row without the flag
      { ...partitioned(), sessions: [real('a', { is_test_data: 'false' })] }, // non-boolean flag
      { ...partitioned(), queues: { unresolved_sessions: { ...partitioned().queues.unresolved_sessions, excluded_test: undefined } } }, // flags but no split
      { ...partitioned(), queues: { unresolved_sessions: { ...partitioned().queues.unresolved_sessions, excluded_test: split({ missing: 6 }) } } }, // test > all
      { ...partitioned(), queues: { unresolved_sessions: { ...partitioned().queues.unresolved_sessions, excluded_test: split({ missing: -1 }) } } },
      { ...partitioned(), queues: { unresolved_sessions: { ...partitioned().queues.unresolved_sessions, excluded_test: { total: 0 } } } }, // missing excluded keys
      { ...partitioned(), queues: { unresolved_sessions: { ...partitioned().queues.unresolved_sessions, missing: undefined } } }, // missing all-population key
      { ...partitioned(), sessions: [real('bad-status', { status: 'unknown' })] },
      { ...partitioned(), sessions: [real('bad-session-status', { session_status: 'unknown' })] },
      { ...partitioned(), sessions: [real('bad-start', { starts_at: 'not-a-date' })] },
      { ...partitioned(), sessions: [real('bad-order', { ends_at: '2099-11-16T06:00:00.000Z' })] },
      { ...partitioned(), sessions: [real('bad-grace', { missing_after_minutes: '15' })] },
      { ...partitioned(), sessions: [real('bad-followup', { open_followups: ['unknown'] })] },
      { ...partitioned(), sessions: [real('bad-checkin', { status: 'present', checked_in_at: null })] },
      { ...partitioned(), sessions: [real('bad-scheduled-checkin', { checked_in_at: '2099-11-16T07:00:00.000Z' })] },
      { ...partitioned(), sessions: [real('bad-exception', { exception: { status: 'unknown' } })] },
      { ...partitioned(), sessions: [real('bad-plan', { plan_status: 'unknown' })] },
      { ...partitioned(), sessions: [real('duplicate')], unresolved_sessions: [real('duplicate')] },
      { sessions: [row('x')], unresolved_sessions: [], queues: { unresolved_sessions: { ...split(), excluded_test: split() } } }, // split but unflagged rows
      { ...partitioned(), sessions: [real('a'), null] }, // a non-object row cannot prove its population
    ];
    for (const [index, value] of broken.entries()) {
      const { counts, lists, population } = buildOperationsBuckets(value, NOW);
      expect(population, String(index)).toBe('invalid');
      for (const key of ['scheduled', 'missing', 'checkout_needed', 'planned_exceptions', 'test_data']) {
        expect(counts[key], `${index} ${key}`).toBeNull();
        expect(lists[key], `${index} ${key}`).toEqual([]);
      }
    }
  });

  it('returns an unknown count when adding a loaded row would overflow a safe aggregate', () => {
    const value = partitioned();
    value.queues.unresolved_sessions.missing = Number.MAX_SAFE_INTEGER;
    value.queues.unresolved_sessions.excluded_test.missing = 0;
    const { counts, population } = buildOperationsBuckets(value, NOW);
    expect(population).toBe('partitioned');
    expect(counts.missing).toBeNull();
  });
});

describe('refresh coordinator', () => {
  it('ignores stale overlapping refreshes and distinguishes committed mutations from refresh failures', async () => {
    const applied = [];
    const coordinator = createRefreshCoordinator((data) => applied.push(data));
    let resolveSlow;
    const slow = coordinator.refresh(() => new Promise((resolve) => { resolveSlow = resolve; }));
    const fast = coordinator.refresh(async () => 'fresh');
    await fast;
    resolveSlow('stale');
    await slow;
    expect(applied).toEqual(['fresh']);

    const ok = await coordinator.mutate(async () => ({ id: 1 }), async () => { throw new Error('network'); });
    expect(ok).toEqual({ committed: true, refreshed: false, message: '처리는 완료됐지만 화면 새로고침에 실패했습니다.' });
    const failed = await coordinator.mutate(async () => { throw new Error('attendance state changed'); }, async () => 'x');
    expect(failed).toEqual({ committed: false, refreshed: false, message: '다른 사용자가 먼저 변경했습니다. 최신 상태를 확인해 주세요.' });
    const both = await coordinator.mutate(async () => ({ id: 2 }), async () => 'after');
    expect(both).toEqual({ committed: true, refreshed: true, message: '' });
    expect(applied.at(-1)).toBe('after');
  });

  it('reports a precise outcome: applied, superseded by a newer refresh (success or stale failure), or thrown when the latest fails', async () => {
    const applied = [];
    const coordinator = createRefreshCoordinator((data) => applied.push(data));
    await expect(coordinator.refreshOutcome(async () => 'a')).resolves.toBe('applied');
    let resolveSlow;
    const slow = coordinator.refreshOutcome(() => new Promise((resolve) => { resolveSlow = resolve; }));
    await expect(coordinator.refreshOutcome(async () => 'b')).resolves.toBe('applied');
    resolveSlow('stale');
    await expect(slow).resolves.toBe('superseded');
    let rejectSlow;
    const failing = coordinator.refreshOutcome(() => new Promise((resolve, reject) => { rejectSlow = reject; }));
    await coordinator.refreshOutcome(async () => 'c');
    rejectSlow(new Error('stale network error'));
    await expect(failing).resolves.toBe('superseded');
    await expect(coordinator.refreshOutcome(async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(applied).toEqual(['a', 'b', 'c']);
    // The boolean refresh() contract used by other screens is unchanged.
    await expect(coordinator.refresh(async () => 'd')).resolves.toBe(true);
  });

  it('suppresses an older failed refresh after a newer refresh has already won', async () => {
    const applied = [];
    const coordinator = createRefreshCoordinator((data) => applied.push(data));
    let rejectSlow;
    const slow = coordinator.refresh(() => new Promise((resolve, reject) => { rejectSlow = reject; }));
    await coordinator.refresh(async () => 'fresh');
    rejectSlow(new Error('stale network error'));
    await expect(slow).resolves.toBe(false);
    expect(applied).toEqual(['fresh']);
  });
});
