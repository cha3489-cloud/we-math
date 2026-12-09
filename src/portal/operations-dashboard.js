// Today-first operations dashboard model. Today's sessions are always complete, so their
// counts are the lengths of the lists shown. Older unresolved sessions, failed and draft parent
// messages, and makeup drafts are keyset-paged; their counts come from the server's full-queue aggregates
// (snapshot.queues) and never drop below the rows already loaded.
import { isCheckoutOverdue, isMissingAttendance } from '../kiosk/rules.js';

export const DASHBOARD_BUCKETS = [
  'scheduled', 'present', 'late', 'missing', 'absent', 'checkout_needed',
  'plan_missing', 'message_failed', 'message_draft', 'planned_exceptions', 'planned_absence_drafts', 'makeup_followup',
  'test_data',
];
const SESSION_BUCKETS = ['scheduled', 'present', 'late', 'missing', 'absent', 'checkout_needed', 'plan_missing', 'planned_exceptions'];

// Paged queues and the id field used to de-duplicate appended pages.
export const QUEUE_KEYS = { unresolved_sessions: 'attendance_id', failed_messages: 'id', draft_messages: 'id', makeup_drafts: 'batch_id' };
// Which paged queue feeds each bucket ("더 보기" target). 'scheduled' never has older rows.
export const BUCKET_QUEUE = {
  present: 'unresolved_sessions', late: 'unresolved_sessions', missing: 'unresolved_sessions', absent: 'unresolved_sessions',
  checkout_needed: 'unresolved_sessions', plan_missing: 'unresolved_sessions', planned_exceptions: 'unresolved_sessions',
  test_data: 'unresolved_sessions',
  message_failed: 'failed_messages', message_draft: 'draft_messages', planned_absence_drafts: 'makeup_drafts', makeup_followup: 'makeup_drafts',
};

const asRows = (value) => (Array.isArray(value) ? value.filter((row) => row && typeof row === 'object') : []);
const hasFollowup = (row, kind) => Array.isArray(row.open_followups) && row.open_followups.includes(kind);
const activeException = (row) => row.exception && row.exception.status === 'active';
const sessionOf = (row) => ({
  starts_at: row.starts_at, ends_at: row.ends_at, status: row.session_status ?? 'scheduled',
  missing_after_minutes: row.missing_after_minutes,
});
const aggregate = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const safeAdd = (left, right) => {
  const value = left + right;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
};
const queueMeta = (snapshot, queue) => {
  const meta = snapshot?.queues?.[queue];
  return meta && typeof meta === 'object' ? meta : null;
};

function classifySessions(rows, now) {
  const lists = Object.fromEntries(SESSION_BUCKETS.map((key) => [key, []]));
  for (const row of rows.filter((r) => (r.session_status ?? 'scheduled') !== 'cancelled')) {
    const status = row.status;
    if (status === 'scheduled') {
      if (activeException(row)) lists.planned_exceptions.push(row);
      else if (hasFollowup(row, 'missing') || isMissingAttendance(row, sessionOf(row), now)) lists.missing.push(row);
      else lists.scheduled.push(row);
    } else if (status === 'present' || status === 'late') {
      lists[status].push(row);
      if (hasFollowup(row, 'checkout_needed') || isCheckoutOverdue(row, sessionOf(row), now)) lists.checkout_needed.push(row);
      if (row.plan_status !== 'published') lists.plan_missing.push(row);
    } else if (status === 'absent' || status === 'excused') {
      lists.absent.push(row);
    }
  }
  return lists;
}

// Test-data population (the same split the Home counts use: students.is_test_data).
//   'partitioned' — every row carries a boolean is_test_data and the older aggregate carries the
//                   excluded_test subset of each bucket: operational buckets show real rows only and
//                   test rows get their own 'test_data' bucket.
//   'legacy'      — a backend from before the split sends neither; every row is counted as before.
//   'invalid'     — anything in between or malformed. No session bucket is shown (counts null),
//                   never a number that might include or drop test rows silently.
const UNRESOLVED_AGGREGATE_KEYS = ['total', ...SESSION_BUCKETS.filter((key) => key !== 'scheduled')];
const isRow = (row) => Boolean(row) && typeof row === 'object' && !Array.isArray(row);
const ATTENDANCE_STATUSES = new Set(['scheduled', 'present', 'late', 'absent', 'excused']);
const SESSION_STATUSES = new Set(['scheduled', 'completed', 'cancelled']);
const FOLLOWUP_KINDS = new Set(['missing', 'checkout_needed']);
const EXCEPTION_STATUSES = new Set(['active', 'consumed', 'expired']);
const PLAN_STATUSES = new Set(['draft', 'published']);
const instant = (value) => (typeof value === 'string' ? Date.parse(value) : NaN);
const nullableInstant = (value) => value === null || Number.isFinite(instant(value));
function validPartitionedSessionRow(row) {
  if (!isRow(row) || typeof row.attendance_id !== 'string' || row.attendance_id.trim() === ''
    || typeof row.is_test_data !== 'boolean' || !ATTENDANCE_STATUSES.has(row.status)
    || !SESSION_STATUSES.has(row.session_status)
    || !Number.isFinite(instant(row.starts_at)) || !Number.isFinite(instant(row.ends_at))
    || instant(row.ends_at) <= instant(row.starts_at)
    || !Number.isInteger(row.missing_after_minutes) || row.missing_after_minutes < 0 || row.missing_after_minutes > 180
    || !Array.isArray(row.open_followups)
    || row.open_followups.some((kind) => !FOLLOWUP_KINDS.has(kind))
    || new Set(row.open_followups).size !== row.open_followups.length
    || !nullableInstant(row.checked_in_at) || !nullableInstant(row.checked_out_at)
    || !(row.exception === null || (isRow(row.exception) && EXCEPTION_STATUSES.has(row.exception.status)))
    || !(row.plan_status === null || PLAN_STATUSES.has(row.plan_status))) return false;
  if (row.status === 'scheduled' && (row.checked_in_at !== null || row.checked_out_at !== null)) return false;
  if ((row.status === 'present' || row.status === 'late') && row.checked_in_at === null) return false;
  if ((row.status === 'absent' || row.status === 'excused') && (row.checked_in_at !== null || row.checked_out_at !== null)) return false;
  if (row.checked_out_at !== null && (row.checked_in_at === null || instant(row.checked_out_at) < instant(row.checked_in_at))) return false;
  return true;
}
function sessionPopulation(snapshot) {
  const rawRows = [snapshot?.sessions, snapshot?.unresolved_sessions].flatMap((value) => (Array.isArray(value) ? value : []));
  const meta = queueMeta(snapshot, 'unresolved_sessions');
  const flagged = rawRows.some((row) => isRow(row) && Object.hasOwn(row, 'is_test_data'));
  const hasSplit = Boolean(meta) && Object.hasOwn(meta, 'excluded_test');
  if (!flagged && !hasSplit) return { kind: 'legacy' };
  if (!rawRows.every(validPartitionedSessionRow)
    || new Set(rawRows.map((row) => row.attendance_id)).size !== rawRows.length) return { kind: 'invalid' };
  if (!meta) return { kind: 'invalid' };
  const excluded = meta.excluded_test;
  if (!isRow(excluded)) return { kind: 'invalid' };
  for (const key of UNRESOLVED_AGGREGATE_KEYS) {
    const value = aggregate(excluded[key]);
    const all = aggregate(meta[key]);
    if (value === null || all === null || value > all) return { kind: 'invalid' };
  }
  return { kind: 'partitioned', excluded };
}

export function buildOperationsBuckets(snapshot, now = new Date()) {
  const lists = {};
  const counts = {};
  const population = sessionPopulation(snapshot);
  const olderMeta = queueMeta(snapshot, 'unresolved_sessions');
  if (population.kind === 'invalid') {
    for (const key of [...SESSION_BUCKETS, 'test_data']) { lists[key] = []; counts[key] = null; }
  } else {
    const split = population.kind === 'partitioned';
    const isTest = (row) => split && row.is_test_data === true;
    const todayRows = asRows(snapshot?.sessions);
    const olderRows = asRows(snapshot?.unresolved_sessions);
    const today = classifySessions(todayRows.filter((row) => !isTest(row)), now);
    const older = classifySessions(olderRows.filter((row) => !isTest(row)), now);
    const excluded = (key) => (split && population.excluded ? population.excluded[key] : 0);
    for (const key of SESSION_BUCKETS) {
      lists[key] = [...today[key], ...older[key]];
      const total = aggregate(olderMeta?.[key]);
      counts[key] = safeAdd(today[key].length, total === null ? older[key].length : Math.max(total - excluded(key), older[key].length));
    }
    const todayTest = todayRows.filter((row) => isTest(row) && (row.session_status ?? 'scheduled') !== 'cancelled');
    const olderTest = olderRows.filter(isTest);
    lists.test_data = [...todayTest, ...olderTest];
    const testTotal = split && population.excluded ? population.excluded.total : null;
    counts.test_data = safeAdd(todayTest.length, testTotal === null ? olderTest.length : Math.max(testTotal, olderTest.length));
  }
  lists.message_failed = asRows(snapshot?.failed_messages).filter((m) => !m.manual_followup_at);
  lists.message_draft = asRows(snapshot?.draft_messages).filter((m) => m.status === 'draft' || m.status === 'approved');
  const batches = asRows(snapshot?.makeup_drafts);
  lists.planned_absence_drafts = batches.filter((b) => b.origin === 'planned_absence' && b.status === 'draft');
  lists.makeup_followup = batches.filter((b) => b.status === 'manual_followup');
  const paged = (key, total) => (total === null ? lists[key].length : Math.max(total, lists[key].length));
  counts.message_failed = paged('message_failed', aggregate(queueMeta(snapshot, 'failed_messages')?.total));
  counts.message_draft = paged('message_draft', aggregate(queueMeta(snapshot, 'draft_messages')?.total));
  const draftMeta = queueMeta(snapshot, 'makeup_drafts');
  counts.planned_absence_drafts = paged('planned_absence_drafts', aggregate(draftMeta?.planned_absence_drafts));
  counts.makeup_followup = paged('makeup_followup', aggregate(draftMeta?.makeup_followup));
  return {
    counts: Object.fromEntries(DASHBOARD_BUCKETS.map((key) => [key, counts[key]])),
    lists: Object.fromEntries(DASHBOARD_BUCKETS.map((key) => [key, lists[key]])),
    population: population.kind,
  };
}

// Appends a keyset page to a snapshot queue without duplicates; returns a new snapshot.
export function mergeQueuePage(snapshot, queue, page) {
  if (!Object.hasOwn(QUEUE_KEYS, queue)) throw new Error('invalid queue');
  const idKey = QUEUE_KEYS[queue];
  const existing = asRows(snapshot?.[queue]);
  const seen = new Set(existing.map((row) => row[idKey]));
  const appended = asRows(page?.items).filter((row) => {
    if (seen.has(row[idKey])) return false;
    seen.add(row[idKey]);
    return true;
  });
  const meta = queueMeta(snapshot, queue) || {};
  return {
    ...snapshot,
    [queue]: [...existing, ...appended],
    queues: {
      ...(snapshot?.queues || {}),
      [queue]: { ...meta, has_more: page?.has_more === true, next_cursor: typeof page?.next_cursor === 'string' ? page.next_cursor : null },
    },
  };
}

// ── realtime + polling ──────────────────────────────────────────────────────
// Secret-free refresh signal only. Operational rows, codes, recipients, tokens and audit
// data are never delivered through Realtime; the client reloads a narrow admin RPC snapshot.
export const OPS_REALTIME_TABLES = Object.freeze([
  'operations_refresh_events',
]);
export const OPS_POLL_MS = 30_000;
export const OPS_REALTIME_DEBOUNCE_MS = 500;

// Single-flight background refresh: realtime bursts are debounced into one request, polling
// stays on as a safety net even after SUBSCRIBED, and at most one refresh runs with at most
// one queued behind it. stop() removes the channel and every timer.
export function createLiveRefresh({
  client, refresh, isActive = () => true, tables = OPS_REALTIME_TABLES,
  pollMs = OPS_POLL_MS, debounceMs = OPS_REALTIME_DEBOUNCE_MS, channelName = 'admin-today-operations',
}) {
  let started = false;
  let stopped = false;
  let channel = null;
  let poll = null;
  let debounce = null;
  let inFlight = null;
  let queued = null;
  let status = 'idle';

  function run() {
    let pending;
    try {
      pending = Promise.resolve(refresh());
    } catch (error) {
      pending = Promise.reject(error);
    }
    inFlight = pending.catch(() => {}).finally(() => { inFlight = null; });
    return inFlight;
  }
  function request() {
    if (stopped) return Promise.resolve();
    if (inFlight) {
      if (!queued) {
        queued = inFlight.then(() => {
          queued = null;
          return stopped ? undefined : run();
        });
      }
      return queued;
    }
    return run();
  }
  function onChange() {
    if (stopped || debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      if (!stopped && isActive()) request();
    }, debounceMs);
  }
  function start() {
    if (started || stopped) return;
    started = true;
    poll = setInterval(() => { if (!stopped && isActive()) request(); }, pollMs);
    if (client && typeof client.channel === 'function') {
      const ch = client.channel(channelName);
      for (const table of tables) ch.on('postgres_changes', { event: '*', schema: 'public', table }, onChange);
      ch.subscribe((next) => { status = next; });
      channel = ch;
    }
  }
  function stop() {
    stopped = true;
    if (poll) clearInterval(poll);
    if (debounce) clearTimeout(debounce);
    poll = null;
    debounce = null;
    if (channel && typeof client?.removeChannel === 'function') {
      Promise.resolve(client.removeChannel(channel)).catch(() => {});
    }
    channel = null;
  }
  return { start, stop, request, status: () => status };
}

export const CONFLICT_COPY = '다른 사용자가 먼저 변경했습니다. 최신 상태를 확인해 주세요.';
export const REFRESH_FAILED_COPY = '처리는 완료됐지만 화면 새로고침에 실패했습니다.';

export function mutationErrorCopy(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (error?.code === '40001' || /state changed|revision changed/.test(message)) return CONFLICT_COPY;
  return message || '처리하지 못했습니다.';
}

// Latest-only refresh guard plus truthful mutation/refresh reporting.
// refreshOutcome() resolves 'applied' when its data was applied and 'superseded' when a newer refresh
// started meanwhile (its success or stale failure is not this caller's to report: the newer refresh
// owns the screen); it throws only when it is still the latest refresh and the load failed.
// refresh() keeps the boolean contract (true only when applied) for callers that need just that.
export const REFRESH_APPLIED = 'applied';
export const REFRESH_SUPERSEDED = 'superseded';
export function createRefreshCoordinator(apply) {
  let latest = 0;
  async function refreshOutcome(load) {
    latest += 1;
    const ticket = latest;
    let data;
    try {
      data = await load();
    } catch (error) {
      if (ticket !== latest) return REFRESH_SUPERSEDED;
      throw error;
    }
    if (ticket !== latest) return REFRESH_SUPERSEDED;
    apply(data);
    return REFRESH_APPLIED;
  }
  async function refresh(load) {
    return (await refreshOutcome(load)) === REFRESH_APPLIED;
  }
  async function mutate(run, load) {
    try {
      await run();
    } catch (error) {
      return { committed: false, refreshed: false, message: mutationErrorCopy(error) };
    }
    try {
      await refresh(load);
      return { committed: true, refreshed: true, message: '' };
    } catch {
      return { committed: true, refreshed: false, message: REFRESH_FAILED_COPY };
    }
  }
  return { refresh, refreshOutcome, mutate, isLatest: (ticket) => ticket === latest };
}
