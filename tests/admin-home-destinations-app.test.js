// @vitest-environment jsdom
// Home count ↔ destination population agreement, end to end. Rows live in a real PGlite database
// with the full migration chain; the canonical Home number comes from the real
// admin_home_snapshot_v1 implementation and today's operations from the real
// admin_operations_snapshot_for. The real admin.js loads its destinations from PostgREST-shaped
// rows built from the same tables (profile UUID + the declared students.account_profile_id
// embed). Every Home action is clicked and its destination must show exactly the population the
// count describes: test-linked work excluded (shown apart, still usable), students by UUID even
// when two share a name.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminAuthMock, adminClientMock, bootAdmin, flushAdmin } from './helpers/admin-app-harness.js';
import { ADMIN, createOpsDb, OPS_MIGRATIONS, pgliteAssets } from './helpers/ops-db.js';
import { ACCOUNT_LINK_EMBED } from '../src/portal/admin-population.js';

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
let seq = 0;
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
async function profile(name, { suspended = false } = {}) {
  const id = uuid(700000 + (seq += 1));
  await db.query(`insert into public.profiles (id, name, suspended_at) values ($1, $2, $3)`, [id, name, suspended ? '2026-01-01T00:00:00Z' : null]);
  return id;
}
async function student(name, { test = false, account = null } = {}) {
  return (await raw(`insert into public.students (name, status, is_test_data, account_profile_id, created_by, updated_by)
    values ($1, 'active', $2, $3, $4, $4) returning id`, [name, test, account, ADMIN]))[0].id;
}
// due: SQL interval relative to now(); attempts: latest-last submission statuses.
async function assignment(profileId, title, { due = null, attempts = [] } = {}) {
  const id = (await raw(`insert into public.assignments (student_id, created_by, title, due_at)
    values ($1, $2, $3, case when $4::text is null then null else now() + $4::interval end) returning id`, [profileId, ADMIN, title, due]))[0].id;
  for (const [index, status] of attempts.entries()) {
    await raw(`insert into public.submissions (assignment_id, student_id, attempt_no, status, body, submitted_at) values ($1, $2, $3, $4, '풀이', now() - interval '3 hours')`,
      [id, profileId, index + 1, status]);
  }
  return id;
}
const question = (profileId, body, status = 'open') => raw(`insert into public.questions (student_id, category, body, status) values ($1, '기타', $2, $3)`, [profileId, body, status]);
// The sessions are anchored to the KST calendar (independent of the wall-clock hour the suite runs
// at); missing/checkout work comes from open follow-ups, which hold at any time of day.
const KST_TODAY = `(((now() at time zone 'Asia/Seoul')::date + time '00:00:01') at time zone 'Asia/Seoul')`;
async function session(startSql) {
  const course = (await raw(`insert into public.courses (name, created_by, updated_by) values ($1, $2, $2) returning id`, [`과정-${seq += 1}`, ADMIN]))[0].id;
  const group = (await raw(`insert into public.class_groups (course_id, name, created_by, updated_by) values ($1, 'A반', $2, $2) returning id`, [course, ADMIN]))[0].id;
  return (await raw(`insert into public.class_sessions (class_group_id, starts_at, ends_at, status, late_after_minutes, missing_after_minutes, created_by, updated_by)
    values ($1, ${startSql}, ${startSql} + interval '1 minute', 'scheduled', 10, 15, $2, $2) returning id`, [group, ADMIN]))[0].id;
}
async function attend(studentId, sessionId, { status = 'scheduled', checkedIn = false, followup = null } = {}) {
  const id = (await raw(`insert into public.attendance_records
      (student_id, class_session_id, scheduled_at, status, checked_in_at, check_in_source, created_by, updated_by)
    select $1, s.id, s.starts_at, $3, case when $4 then s.starts_at else null end, case when $4 then 'kiosk' else null end, $5, $5
    from public.class_sessions s where s.id = $2 returning id`, [studentId, sessionId, status, checkedIn, ADMIN]))[0].id;
  if (followup) await raw(`insert into public.attendance_followups (attendance_id, kind) values ($1, $2)`, [id, followup]);
  return id;
}

// PostgREST-shaped rows (what admin.js selects), built from the same tables.
const PROFILE_JSON = `jsonb_build_object('name', p.name, 'suspended_at', p.suspended_at,
  'students', (select jsonb_build_object('id', st.id, 'is_test_data', st.is_test_data) from public.students st where st.account_profile_id = p.id))`;
const assignmentRows = async () => (await all(`select jsonb_build_object('id', a.id, 'student_id', a.student_id, 'title', a.title, 'description', a.description,
    'due_at', a.due_at, 'created_at', a.created_at, 'profiles', ${PROFILE_JSON},
    'submissions', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'attempt_no', s.attempt_no, 'status', s.status, 'body', s.body,
      'file_paths', to_jsonb(s.file_paths), 'submitted_at', s.submitted_at, 'reviewed_at', s.reviewed_at) order by s.attempt_no)
      from public.submissions s where s.assignment_id = a.id), '[]'::jsonb)) as r
  from public.assignments a join public.profiles p on p.id = a.student_id order by a.id::text`)).map((row) => row.r);
const questionRows = async () => (await all(`select jsonb_build_object('id', q.id, 'student_id', q.student_id, 'category', q.category, 'body', q.body,
    'status', q.status, 'created_at', q.created_at, 'answer_body', q.answer_body, 'answered_at', q.answered_at, 'answer_file_paths', '[]'::jsonb,
    'profiles', ${PROFILE_JSON}, 'assignments', null) as r
  from public.questions q join public.profiles p on p.id = q.student_id order by q.id::text`)).map((row) => row.r);

// Applies the top-level filters admin.js uses (eq/gt/order/limit) to a table snapshot.
function serve(rows, q) {
  let out = rows.filter((row) => q.filters.every(([op, column, value]) => {
    if (op === 'eq' && !column.includes('.')) return row[column] === value;
    if (op === 'gt' && column === 'id') return String(row.id) > String(value);
    return true;
  }));
  const order = q.filters.find(([op]) => op === 'order');
  if (order) {
    const [, column, { ascending = true } = {}] = order;
    out = [...out].sort((a, b) => (String(a[column]) < String(b[column]) ? -1 : String(a[column]) > String(b[column]) ? 1 : 0) * (ascending ? 1 : -1));
  }
  const limit = q.filters.find(([op]) => op === 'limit');
  if (limit) out = out.slice(0, limit[1]);
  if (q.head) return { data: null, count: out.length, error: null };
  return { data: out.map((row) => structuredClone(row)), count: out.length, error: null };
}

const ids = {};
let tables;
async function boot({ mutate = (t) => t } = {}) {
  return bootAdmin({ configure: (fake) => {
    fake.tableHandlers.assignments = (q) => serve(mutate(tables).assignments, q);
    fake.tableHandlers.questions = (q) => serve(mutate(tables).questions, q);
    fake.rpcHandlers.admin_home_snapshot_v1 = async () => ({ data: (await one(`select private.admin_home_snapshot_for(now()) as v`)).v, error: null });
    fake.rpcHandlers.admin_today_operations = async () => ({
      data: (await one(`select private.admin_operations_snapshot_for((now() at time zone 'Asia/Seoul')::date) as s`)).s, error: null,
    });
    fake.rpcHandlers.admin_today_operations_v1 = async ({ p_as_of: asOf }) => ({
      data: (await one(`select private.admin_operations_snapshot_for(($1::timestamptz at time zone 'Asia/Seoul')::date) as s`, [asOf])).s, error: null,
    });
    fake.rpcHandlers.admin_run_attendance_followups = () => ({ data: {}, error: null });
  } });
}
const homeCount = (key) => {
  const node = document.querySelector(`[data-home-action="${key}"] .home-action-count`);
  return node ? Number(node.textContent.replace('건', '')) : null;
};
async function clickHome(key) {
  document.querySelector(`[data-home-action="${key}"] button`).click();
  await flushAdmin(60);
}
async function backHome() {
  document.getElementById('adminViewBack').click();
  await flushAdmin(60);
}
const texts = (selector) => [...document.querySelectorAll(selector)].map((node) => node.textContent);

beforeAll(async () => {
  db = await createOpsDb(OPS_MIGRATIONS, { supabaseDefaultPrivileges: true, pglite: await pgliteAssets() });
  // Two different students share the display name 김학생.
  ids.pA = await profile('김학생');
  ids.pB = await profile('김학생');
  ids.pU = await profile('계정만'); // login account without a registry row (unlinked: counted)
  ids.pT = await profile('가상계정');
  ids.pS = await profile('정지계정', { suspended: true });
  ids.SA = await student('김학생', { account: ids.pA });
  ids.SB = await student('김학생', { account: ids.pB });
  ids.ST = await student('가상학생', { test: true, account: ids.pT });
  ids.ST2 = await student('가상학생2', { test: true });
  await student('정지학생', { account: ids.pS });

  await assignment(ids.pA, 'A-원장확인', { due: '-5 days' });
  await assignment(ids.pA, 'A-지연', { due: '-1 day' });
  await assignment(ids.pA, 'A-제출', { attempts: ['submitted'] });
  await assignment(ids.pA, 'A-수정', { attempts: ['needs_revision'] });
  await assignment(ids.pA, 'A-열림', { due: '+3 days' });
  await assignment(ids.pB, 'B-제출', { attempts: ['submitted'] });
  await assignment(ids.pU, 'U-지연', { due: '-1 day' });
  for (const [title, options] of [['T-제출', { attempts: ['submitted'] }], ['T-원장확인', { due: '-5 days' }], ['T-수정', { attempts: ['needs_revision'] }], ['T-지연', { due: '-1 day' }]]) {
    await assignment(ids.pT, title, options);
  }
  await assignment(ids.pS, 'S-제출', { attempts: ['submitted'] });
  await question(ids.pB, 'B-질문');
  await question(ids.pU, 'U-질문');
  await question(ids.pT, 'T-질문');
  await question(ids.pS, 'S-질문'); // suspended: still in the open-question population
  await question(ids.pA, 'A-답변됨', 'answered');

  // Attendance: a session at the start of today (KST) and one three days earlier.
  const today = await session(KST_TODAY);
  ids.missingToday = await attend(ids.SA, today, { followup: 'missing' });
  ids.checkoutToday = await attend(ids.SB, today, { status: 'present', checkedIn: true, followup: 'checkout_needed' });
  await attend(ids.ST, today, { followup: 'missing' }); // test
  await attend(ids.ST2, today, { status: 'present', checkedIn: true, followup: 'checkout_needed' }); // test
  const older = await session(`${KST_TODAY} - interval '3 days'`);
  ids.missingOlder = await attend(ids.SB, older); // missing (older)
  await attend(ids.ST, older); // test: missing (older)

  tables = { assignments: await assignmentRows(), questions: await questionRows() };
}, 180_000);
afterAll(async () => { if (db) await db.close(); db = null; });

describe('Home action → destination population agreement (canonical Home, real loaders)', () => {
  it('starts from the canonical counts: test-linked work excluded, students counted by UUID', async () => {
    await boot();
    expect([homeCount('missing'), homeCount('checkout'), homeCount('principalCheck'), homeCount('submitted'),
      homeCount('revision'), homeCount('overdue'), homeCount('questions'), homeCount('students')]).toEqual([2, 1, 1, 2, 1, 2, 3, 3]);
  });

  it('제출 검토 대기 → the review queue lists exactly that many submissions; the test one stays reviewable but apart', async () => {
    await boot();
    const count = homeCount('submitted');
    await clickHome('submitted');
    const real = texts('#queue .queue-row:not(.queue-row-test) strong');
    expect(real).toHaveLength(count);
    expect(real).toEqual(['김학생', '김학생']);
    expect(texts('#queue .queue-row-test')).toHaveLength(1);
    expect(texts('#queue .queue-row-test')[0]).toContain('가상 테스트');
    expect(document.getElementById('queuePopulation').textContent).toContain('가상 테스트 제출 1건');
  });

  for (const [key, filter] of [['principalCheck', 'principal_check'], ['revision', 'needs_revision'], ['overdue', 'overdue']]) {
    it(`${key} → 후속 확인 filtered to ${filter} shows exactly the Home count, no test-linked work`, async () => {
      await boot();
      const count = homeCount(key);
      await clickHome(key);
      const titles = texts('#actionItems article .workflow-title');
      expect(titles, filter).toHaveLength(count);
      expect(titles.some((title) => title.startsWith('T-'))).toBe(false);
      expect(document.getElementById('actionPopulation').textContent).toContain('가상 테스트');
    });
  }

  it('미답변 질문 → the inbox shows exactly that many open questions (suspended included); the test one apart', async () => {
    await boot();
    const count = homeCount('questions');
    await clickHome('questions');
    const real = [...document.querySelectorAll('#questionsList article:not(.question-test)')];
    expect(real).toHaveLength(count);
    expect(real.map((card) => card.querySelector('p:not(.meta)')?.textContent).sort()).toEqual(['B-질문', 'S-질문', 'U-질문']);
    expect(document.querySelectorAll('#questionsList article.question-test')).toHaveLength(1);
    expect(document.getElementById('questionsPopulation').textContent).toContain('가상 테스트 질문 1건');
  });

  it('조치 필요한 학생 → one card per student UUID: both 김학생 cards, no test student', async () => {
    await boot();
    const count = homeCount('students');
    await clickHome('students');
    const cards = [...document.querySelectorAll('#studentStatusItems article')];
    expect(cards).toHaveLength(count);
    expect(cards.map((card) => card.querySelector('h3').textContent).sort()).toEqual(['계정만', '김학생', '김학생']);
    expect(document.getElementById('studentStatusPopulation').textContent).toContain('가상 테스트');
  });

  it('a duplicate-name student card opens that student\'s own submission, questions and history (by UUID)', async () => {
    const { fake } = await boot();
    await clickHome('students');
    // 김학생 B has one submission and one open question; 김학생 A has four action items.
    const cardB = [...document.querySelectorAll('#studentStatusItems article')].find((card) => card.textContent.includes('질문 1') && card.querySelector('h3').textContent === '김학생');
    [...cardB.querySelectorAll('button')].find((b) => b.textContent.startsWith('검토 대기')).click();
    await flushAdmin(60);
    expect(document.getElementById('reviewHead').textContent).toContain('B-제출');

    await backHome();
    await clickHome('students');
    const cardB2 = [...document.querySelectorAll('#studentStatusItems article')].find((card) => card.textContent.includes('질문 1') && card.querySelector('h3').textContent === '김학생');
    [...cardB2.querySelectorAll('button')].find((b) => b.textContent.startsWith('질문')).click();
    await flushAdmin(60);
    const inbox = fake.queries.filter((q) => q.table === 'questions' && !q.head).at(-1);
    expect(inbox.filters).toContainEqual(['eq', 'student_id', ids.pB]);
    expect(inbox.filters.some(([, column]) => String(column).includes('name'))).toBe(false);
    expect([...document.querySelectorAll('#questionsList article')].map((card) => card.querySelector('p:not(.meta)').textContent)).toEqual(['B-질문']);

    await backHome();
    await clickHome('students');
    const cardB3 = [...document.querySelectorAll('#studentStatusItems article')].find((card) => card.textContent.includes('질문 1') && card.querySelector('h3').textContent === '김학생');
    [...cardB3.querySelectorAll('button')].find((b) => b.textContent === '과제 이력 보기').click();
    await flushAdmin(60);
    const history = fake.queries.filter((q) => q.table === 'assignments' && q.options?.count === 'exact').at(-1);
    expect(history.filters).toContainEqual(['eq', 'student_id', ids.pB]);
    expect(history.filters.some(([, column]) => String(column).includes('name'))).toBe(false);
    expect(texts('#workflows h3, #workflows .workflow-title').join(' ')).not.toContain('A-');
  });

  it('every learning destination selects the profile UUID and the declared account bridge', async () => {
    const { fake } = await boot();
    await clickHome('submitted');
    await backHome();
    await clickHome('questions');
    await backHome();
    await clickHome('students');
    // 과제 이력 (count: 'exact') is not a Home destination; it filters by profile UUID only.
    const destinations = fake.queries.filter((entry) => ['assignments', 'questions'].includes(entry.table) && !entry.head && entry.options?.count !== 'exact');
    expect(destinations.length).toBeGreaterThan(3);
    for (const q of destinations) {
      expect(q.select, q.table).toContain('student_id');
      expect(q.select, q.table).toContain(ACCOUNT_LINK_EMBED);
      expect(q.select, q.table).not.toMatch(/phone/);
    }
  });

  it('출석 미확인 / 하원 확인 필요 → today\'s attendance buckets equal the Home counts; test rows in 가상 테스트', async () => {
    await boot();
    const missing = homeCount('missing');
    const checkout = homeCount('checkout');
    await clickHome('missing');
    const bucket = (key) => document.querySelector(`[data-bucket="${key}"] .today-ops-count`).textContent;
    expect(Number(bucket('missing'))).toBe(missing);
    expect(Number(bucket('checkout_needed'))).toBe(checkout);
    expect(Number(bucket('test_data'))).toBe(3);
    document.querySelector('[data-bucket="missing"]').click();
    expect(texts('#todayOpsList article h4').sort()).toEqual(['김학생', '김학생']);
    document.querySelector('[data-bucket="test_data"]').click();
    expect(texts('#todayOpsList article h4').sort()).toEqual(['가상학생', '가상학생', '가상학생2']);
  });

  // The Home action itself opens its exact bucket; the operator never has to pick it again.
  const pressedBucket = () => [...document.querySelectorAll('#todayOpsCounts [data-bucket]')]
    .filter((node) => node.getAttribute('aria-pressed') === 'true').map((node) => node.dataset.bucket);
  const shownAttendance = () => [...document.querySelectorAll('#todayOpsList article')].map((card) => card.dataset.attendanceId).sort();

  it('출석 미확인 opens the missing bucket with exactly its attendance rows', async () => {
    await boot();
    const count = homeCount('missing');
    await clickHome('missing');
    expect(pressedBucket()).toEqual(['missing']);
    expect(shownAttendance()).toEqual([ids.missingToday, ids.missingOlder].sort());
    expect(shownAttendance()).toHaveLength(count);
  });

  it('하원 확인 필요 opens the checkout_needed bucket with exactly its attendance rows', async () => {
    await boot();
    const count = homeCount('checkout');
    await clickHome('checkout');
    expect(pressedBucket()).toEqual(['checkout_needed']);
    expect(shownAttendance()).toEqual([ids.checkoutToday]);
    expect(shownAttendance()).toHaveLength(count);
  });

  it('a second Home action overrides the bucket left by the first visit; back returns focus to its launcher', async () => {
    await boot();
    await clickHome('missing');
    expect(pressedBucket()).toEqual(['missing']);
    await backHome();
    expect(document.activeElement).toBe(document.querySelector('[data-home-action="missing"] button'));
    await clickHome('checkout');
    expect(pressedBucket()).toEqual(['checkout_needed']);
    expect(shownAttendance()).toEqual([ids.checkoutToday]);
    await backHome();
    expect(document.activeElement).toBe(document.querySelector('[data-home-action="checkout"] button'));
    // The plain sidebar entry keeps the operator's last bucket (no Home target).
    document.querySelector('#adminSidebar [data-admin-view="today-attendance"]').click();
    await flushAdmin(60);
    expect(pressedBucket()).toEqual(['checkout_needed']);
  });

  it('a Home action superseded before its destination loads does not select its bucket', async () => {
    await boot();
    document.querySelector('[data-home-action="missing"] button').click();
    document.getElementById('adminViewBack').click();
    await flushAdmin(60);
    await clickHome('checkout');
    expect(pressedBucket()).toEqual(['checkout_needed']);
    expect(shownAttendance()).toEqual([ids.checkoutToday]);
  });
});

describe('Home destinations fail closed when the account link cannot be proven', () => {
  // A row whose profile does not carry the embedded link (e.g. a select or proxy that dropped it).
  // One open, active row of each kind (so it is inside every destination's population).
  const unlinkedShape = (row) => ({ ...row, profiles: { name: row.profiles.name, suspended_at: row.profiles.suspended_at } });
  const dropLink = (t) => ({
    assignments: t.assignments.map((row) => (row.title === 'B-제출' ? unlinkedShape(row) : row)),
    questions: t.questions.map((row) => (row.body === 'B-질문' ? unlinkedShape(row) : row)),
  });

  it('shows no review queue, no follow-up/student list and no inbox list instead of guessing the population', async () => {
    await boot({ mutate: dropLink });
    await clickHome('submitted');
    expect(document.querySelectorAll('#queue .queue-row')).toHaveLength(0);
    expect(document.getElementById('queuePopulation').textContent).toContain('확인할 수 없어');
    await backHome();
    await clickHome('principalCheck');
    expect(document.querySelectorAll('#actionItems article')).toHaveLength(0);
    expect(document.querySelectorAll('#studentStatusItems article')).toHaveLength(0);
    expect(document.getElementById('actionSummaryCount').textContent).toBe('확인 불가');
    expect(document.getElementById('studentStatusSummaryCount').textContent).toBe('확인 불가');
    await backHome();
    await clickHome('questions');
    expect(document.querySelectorAll('#questionsList article')).toHaveLength(0);
    expect(document.getElementById('questionsPopulation').textContent).toContain('확인할 수 없어');
  });
});
