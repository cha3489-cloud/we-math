// Home population boundary for learning rows (assignments, questions).
//
// The canonical Home (admin_home_snapshot_v1) counts learning work by login account (profile
// UUID) and leaves out every account linked to an is_test_data registry student. Every Home
// destination (제출 검토, 후속 확인, 학생별 현재 상태, 학생 질문) decides membership here, from the
// same declared facts: the row's own student_id (the profile UUID) and the registry bridge
// students.account_profile_id (unique), embedded under the profile. Names and phones are never
// used to identify anyone. A row that cannot prove its identity or link makes the whole batch
// unprovable (AdminPopulationError); nothing is silently kept in or dropped from a list.

// PostgREST embed of the declared bridge, nested under profiles(...): only the registry id and the
// test flag, no PII.
export const ACCOUNT_LINK_EMBED = 'students!students_account_profile_id_fkey(id,is_test_data)';

export class AdminPopulationError extends Error {
  constructor(reason) {
    super('학생 구분 정보(가상 테스트·계정 연결)를 확인할 수 없어 목록을 표시하지 않았습니다. 새로고침해 주세요.');
    this.name = 'AdminPopulationError';
    this.reason = reason;
  }
}

// A destination row (or page) that does not have the declared shape: same fail-closed handling as
// an unprovable population, with copy that does not blame the student link.
export class AdminRowContractError extends AdminPopulationError {
  constructor(reason) {
    super(reason);
    this.name = 'AdminRowContractError';
    this.message = '서버 응답 형식을 확인할 수 없어 목록을 표시하지 않았습니다. 새로고침해 주세요.';
  }
}

const fail = (reason) => { throw new AdminPopulationError(reason); };
export const failRow = (reason) => { throw new AdminRowContractError(reason); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isUuid = (value) => typeof value === 'string' && UUID.test(value);
export const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

// A PostgREST timestamptz: full date and time with seconds, optional fraction (≤ µs) and an explicit
// zone. Returns microseconds since the epoch (exact for any real date), or null when the text is not
// such a timestamp or names an impossible date/time.
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
export function timestampMicros(value) {
  const match = typeof value === 'string' ? TIMESTAMP.exec(value) : null;
  if (!match) return null;
  const [, y, mo, d, h, mi, s, fraction = '', sign, oh = '0', om = '0'] = match;
  const [year, month, day, hour, minute, second] = [y, mo, d, h, mi, s].map(Number);
  if (hour > 23 || minute > 59 || second > 59 || Number(oh) > 15 || Number(om) > 59) return null;
  const local = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day) return null;
  const offsetMs = (sign === '-' ? -1 : 1) * (Number(oh) * 60 + Number(om)) * 60_000;
  return (local.getTime() - (sign ? offsetMs : 0)) * 1000 + Number(fraction.padEnd(6, '0'));
}
export const isTimestamp = (value) => timestampMicros(value) !== null;

// Complete unique-id keyset scan: pages ordered by id and advanced with gt(id). Every page must be an
// array of at most pageSize plain rows whose lowercase UUID ids strictly increase past the cursor, so
// no row is skipped or counted twice. The scan ends only on an empty page (a server row cap below
// pageSize cannot truncate it). A fetch error propagates unchanged; a page that breaks the contract
// is AdminRowContractError.
export async function collectIdKeyset(fetchPage, pageSize) {
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new Error('pageSize must be a positive integer');
  const rows = [];
  let cursor = null;
  for (;;) {
    const page = await fetchPage(cursor, pageSize);
    if (!Array.isArray(page) || page.length > pageSize) failRow('keyset page');
    if (!page.length) return rows;
    for (const row of page) {
      if (!isObject(row) || !isUuid(row.id) || (cursor !== null && !(row.id > cursor))) failRow('keyset row');
      cursor = row.id;
      rows.push(row);
    }
  }
}

// Display order of a complete list: created_at (exact to the microsecond), an exact tie broken by id.
// 'asc' = oldest first; 'desc' = newest first. A row without a provable created_at is a contract error.
export function orderByCreatedAt(rows, direction) {
  const keyed = rows.map((row) => {
    const at = timestampMicros(row?.created_at);
    if (at === null || !isUuid(row.id)) failRow('created_at');
    return { row, at };
  });
  const sign = direction === 'desc' ? -1 : 1;
  return keyed.sort((a, b) => sign * (a.at - b.at || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0))).map(({ row }) => row);
}
// PostgREST returns a to-one embed as an object (or null); older versions as a 0/1-element array.
function toOne(value, reason) {
  if (value === null) return null;
  if (isObject(value)) return value;
  if (Array.isArray(value) && value.length <= 1 && value.every(isObject)) return value[0] ?? null;
  return fail(reason);
}

// { profileId, studentId | null, isTestData } of one learning row.
export function accountIdentity(row) {
  if (!isObject(row) || !isUuid(row.student_id)) fail('profile id');
  const profile = toOne(row.profiles, 'profile relation');
  if (!profile) fail('profile relation');
  // An absent embed key means the link was not requested/returned: unknown, never "unlinked".
  if (!Object.hasOwn(profile, 'students')) fail('account link missing');
  const link = toOne(profile.students, 'account link');
  if (link === null) return { profileId: row.student_id, studentId: null, isTestData: false };
  if (!isUuid(link.id) || typeof link.is_test_data !== 'boolean') fail('account link');
  return { profileId: row.student_id, studentId: link.id, isTestData: link.is_test_data };
}

// Splits rows into the Home population (`eligible`: real or unlinked accounts) and test-linked
// rows (`test`), each entry { row, identity }, preserving order. One profile must resolve to the
// same registry link in every row, and one registry student to one profile (the bridge is unique).
export function partitionAccountRows(rows) {
  if (!Array.isArray(rows)) fail('rows');
  const linkOfProfile = new Map();
  const profileOfStudent = new Map();
  const eligible = [];
  const test = [];
  for (const row of rows) {
    const identity = accountIdentity(row);
    if (linkOfProfile.has(identity.profileId) && linkOfProfile.get(identity.profileId) !== identity.studentId) fail('profile linked twice');
    linkOfProfile.set(identity.profileId, identity.studentId);
    if (identity.studentId !== null) {
      if (profileOfStudent.has(identity.studentId) && profileOfStudent.get(identity.studentId) !== identity.profileId) fail('student linked twice');
      profileOfStudent.set(identity.studentId, identity.profileId);
    }
    (identity.isTestData ? test : eligible).push({ row, identity });
  }
  return { eligible, test };
}
