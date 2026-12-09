// Admin Home canonical snapshot adapter (contract admin_home_snapshot.v1).

export const ADMIN_HOME_SNAPSHOT_RPC = 'admin_home_snapshot_v1';
export const ADMIN_HOME_SNAPSHOT_VERSION = 'admin_home_snapshot.v1';
export const ADMIN_HOME_SNAPSHOT_METRIC_KEYS = Object.freeze([
  'students_active', 'students_paused', 'students_returning', 'students_withdrawn',
  'sessions_today',
  'attendance_missing_today', 'attendance_missing_older', 'attendance_missing',
  'checkout_needed_today', 'checkout_needed_older', 'checkout_needed',
  'assignments_principal_check', 'assignments_submitted', 'assignments_needs_revision', 'assignments_overdue',
  'questions_open', 'students_needing_action',
]);

export class AdminHomeSnapshotContractError extends Error {
  constructor(reason) {
    super(`admin home snapshot contract violation: ${reason}`);
    this.name = 'AdminHomeSnapshotContractError';
    this.reason = reason;
  }
}

const TOP_LEVEL_KEYS = ['version', 'generated_at', 'as_of_day', 'metrics', 'needs_action_students'];
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

const fail = (reason) => { throw new AdminHomeSnapshotContractError(reason); };
const isPlainObject = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
const hasExactKeys = (value, keys) => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};
const pad = (value, length = 2) => String(value).padStart(length, '0');
const utcDay = (date) => `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;

// generated_at is PostgreSQL's canonical UTC rendering with microseconds; the date and time must
// round-trip through Date.UTC so impossible dates (2026-02-30) are rejected, not rolled over.
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;
function parseGeneratedAt(value) {
  const match = typeof value === 'string' ? TIMESTAMP.exec(value) : null;
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  const roundTrips = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second;
  return roundTrips ? date : null;
}

// Account-linked domains reach the registry only through students.account_profile_id, so their
// metrics carry an `unlinked` subset count; registry-keyed metrics must carry null.
const ACCOUNT_LINKED_METRICS = new Set([
  'assignments_principal_check', 'assignments_submitted', 'assignments_needs_revision', 'assignments_overdue',
  'questions_open', 'students_needing_action',
]);
const METRIC_FIELDS = ['key', 'count', 'excluded_test', 'unlinked'];
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

// The array must carry exactly the v1 identities in the v1 order: a missing, extra, duplicated,
// renamed or reordered metric is a different contract, never silently re-keyed.
function parseMetrics(value) {
  if (!Array.isArray(value) || value.length !== ADMIN_HOME_SNAPSHOT_METRIC_KEYS.length) fail('metrics');
  const metrics = {};
  value.forEach((metric, index) => {
    const key = ADMIN_HOME_SNAPSHOT_METRIC_KEYS[index];
    if (!isPlainObject(metric) || !hasExactKeys(metric, METRIC_FIELDS) || metric.key !== key) fail(`metric ${index}`);
    if (!isCount(metric.count) || !isCount(metric.excluded_test)) fail(`${key} count`);
    const unlinkedOk = ACCOUNT_LINKED_METRICS.has(key)
      ? isCount(metric.unlinked) && metric.unlinked <= metric.count
      : metric.unlinked === null;
    if (!unlinkedOk) fail(`${key} unlinked`);
    metrics[key] = Object.freeze({ count: metric.count, excludedTest: metric.excluded_test, unlinked: metric.unlinked });
  });
  return metrics;
}

// Sum of non-negative safe integers, or a contract violation once the exact sum leaves the safe
// range (beyond it doubles round, so a comparison or a rendered number would be wrong).
export function safeSum(values) {
  let total = 0;
  for (const value of values) {
    total += value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}
const sumOrFail = (values, reason) => {
  const total = safeSum(values);
  if (total === null) fail(`${reason} not a safe integer`);
  return total;
};

const ASSIGNMENT_METRICS = ['assignments_principal_check', 'assignments_submitted', 'assignments_needs_revision', 'assignments_overdue'];
// The four populations an account-linked count is split into. linked = count − unlinked.
const DIMENSIONS = {
  count: (metric) => metric.count,
  excludedTest: (metric) => metric.excludedTest,
  unlinked: (metric) => metric.unlinked,
  linked: (metric) => metric.count - metric.unlinked,
};

// Relations that hold by construction on the server. A response that breaks one is internally
// inconsistent (mixed versions, partial writes, a proxy rewriting numbers) and is never shown.
function checkTotals(m) {
  for (const field of ['count', 'excludedTest']) {
    const missing = sumOrFail([m.attendance_missing_today[field], m.attendance_missing_older[field]], 'attendance_missing total');
    const checkout = sumOrFail([m.checkout_needed_today[field], m.checkout_needed_older[field]], 'checkout_needed total');
    if (m.attendance_missing[field] !== missing) fail('attendance_missing total');
    if (m.checkout_needed[field] !== checkout) fail('checkout_needed total');
    // A missing row is 'scheduled' and a checkout row is 'present'/'late': disjoint subsets of today.
    const todayWork = sumOrFail([m.attendance_missing_today[field], m.checkout_needed_today[field]], 'today buckets');
    if (todayWork > m.sessions_today[field]) fail('today buckets exceed sessions');
  }
  // Every counted assignment belongs to a student needing action; each such student has at least
  // one counted assignment or open question. Both hold separately for every dimension: a test /
  // unlinked / linked student needs test / unlinked / linked work, and such work always makes such
  // a student need action. (Open questions of suspended accounts are counted but make nobody need
  // action, so questions alone imply nothing.)
  for (const [dimension, of] of Object.entries(DIMENSIONS)) {
    const work = sumOrFail(ASSIGNMENT_METRICS.map((key) => of(m[key])), `${dimension} assignment work`);
    const bound = sumOrFail([work, of(m.questions_open)], `${dimension} work and questions`);
    const students = of(m.students_needing_action);
    if (students > bound) fail(`students_needing_action ${dimension} above work`);
    if (work > 0 && students === 0) fail(`${dimension} work without students_needing_action`);
  }
  // Values the Home renders as sums.
  sumOrFail(['students_active', 'students_paused', 'students_returning', 'students_withdrawn'].map((key) => m[key].excludedTest), 'excluded test students');
  sumOrFail([m.assignments_needs_revision.count, m.assignments_overdue.count], 'revision + overdue');
}

// PostgreSQL renders uuid values in lowercase canonical form; anything else is not this contract.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isUuid = (value) => typeof value === 'string' && UUID.test(value);
function parseStudents(value, metric) {
  if (!Array.isArray(value)) fail('needs_action_students');
  const profiles = new Set();
  const students = new Set();
  const rows = value.map((row, index) => {
    if (!isPlainObject(row) || !hasExactKeys(row, ['profile_id', 'student_id'])) fail(`identity ${index}`);
    if (!isUuid(row.profile_id) || !(row.student_id === null || isUuid(row.student_id))) fail(`identity ${index} uuid`);
    if (profiles.has(row.profile_id) || (row.student_id !== null && students.has(row.student_id))) fail(`identity ${index} duplicate`);
    profiles.add(row.profile_id);
    if (row.student_id !== null) students.add(row.student_id);
    return Object.freeze({ profileId: row.profile_id, studentId: row.student_id });
  });
  if (rows.length !== metric.count) fail('needs_action_students count');
  if (rows.length - students.size !== metric.unlinked) fail('needs_action_students unlinked');
  return rows;
}

export function parseAdminHomeSnapshot(data) {
  if (!isPlainObject(data) || !hasExactKeys(data, TOP_LEVEL_KEYS)) fail('envelope');
  if (data.version !== ADMIN_HOME_SNAPSHOT_VERSION) fail('version');
  const generatedAt = parseGeneratedAt(data.generated_at);
  if (!generatedAt) fail('generated_at');
  // as_of_day is the Asia/Seoul calendar day of generated_at (UTC+9, no DST).
  if (data.as_of_day !== utcDay(new Date(generatedAt.getTime() + KST_OFFSET_MS))) fail('as_of_day');
  const metrics = parseMetrics(data.metrics);
  checkTotals(metrics);
  const needsActionStudents = parseStudents(data.needs_action_students, metrics.students_needing_action);
  return Object.freeze({
    version: data.version,
    generatedAt: data.generated_at,
    asOfDay: data.as_of_day,
    metrics: Object.freeze(metrics),
    needsActionStudents: Object.freeze(needsActionStudents),
  });
}

// Only "this exact RPC does not exist yet" (new frontend, database without the migration) allows
// the staged-rollout fallback. `$` and `_` are legal PostgreSQL identifier characters, so
// public.admin_home_snapshot_v1$shadow or _v10 is a different function; the schema must be exactly
// public. Only `message` is read: PostgREST hints may name a different, merely similar function.
const IDENT = 'A-Za-z0-9_$';
const MISSING_RPC = new RegExp(`(?:^|[^${IDENT}.])public\\.${ADMIN_HOME_SNAPSHOT_RPC}(?![${IDENT}])`);
export function isAdminHomeSnapshotMissing(error) {
  if (!error || typeof error.message !== 'string') return false;
  if (error.code !== 'PGRST202' && error.code !== '42883') return false;
  return MISSING_RPC.test(error.message);
}

export function createAdminHomeSnapshotRepository(client) {
  return {
    async load() {
      const { data, error } = await client.rpc(ADMIN_HOME_SNAPSHOT_RPC);
      if (error) throw error;
      return parseAdminHomeSnapshot(data);
    },
  };
}
