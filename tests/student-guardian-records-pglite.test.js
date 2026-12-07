import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createOpsDb, seedClass, asActor, OPS_MIGRATIONS, ADMIN, STUDENT_PROFILE, OTHER_PROFILE } from './helpers/ops-db.js';

// Student portal overview + guardian protected daily report share link, against the full ops chain.
const MIGRATION = '20261208000000_student_guardian_records.sql';
const TOKEN_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

let db;
afterEach(async () => { if (db) await db.close(); db = null; });

const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
const as = async (actor, fn) => {
  await asActor(db, actor);
  try { return await fn(); } finally { await asActor(db); }
};
const STUDENT = { uid: STUDENT_PROFILE, admin: false };
const OTHER = { uid: OTHER_PROFILE, admin: false };

async function boot(opts) {
  db = await createOpsDb(OPS_MIGRATIONS.includes(MIGRATION) ? OPS_MIGRATIONS : [...OPS_MIGRATIONS, MIGRATION], opts);
  await asActor(db);
}

// ── overview fixtures ─────────────────────────────────────────────────────────
// NOW is 2099-11-20 12:00 KST. Window: 2099-10-24 .. 2099-11-20 (KST), i.e. from 2099-10-23T15:00:00Z.
const NOW = '2099-11-20T03:00:00Z';
const overviewAt = (actor, at = NOW) => as(actor, async () => (await one(`select private.student_portal_overview_at($1::timestamptz) v`, [at])).v);

async function session(group, startsAt, endsAt) {
  return (await one(`select public.admin_create_class_session($1, $2::timestamptz, $3::timestamptz, 8) id`, [group, startsAt, endsAt])).id;
}
const attendanceOf = async (sessionId, student) => (await one(`select id from public.attendance_records where class_session_id=$1 and student_id=$2`, [sessionId, student])).id;
// Seeds final attendance states directly (triggers off: this tests the read model, not the kiosk flow).
async function mark(attendanceId, status, at) {
  await db.exec(`alter table public.attendance_records disable trigger user`);
  try {
    await db.query(`update public.attendance_records set status=$2::text,
      checked_in_at = case when $2::text in ('present', 'late') then $3::timestamptz end where id=$1`, [attendanceId, status, at ?? null]);
  } finally {
    await db.exec(`alter table public.attendance_records enable trigger user`);
  }
}
async function plan(student, date, items, { publish = true } = {}) {
  const id = (await one(`select public.admin_save_learning_plan_draft($1, $2::date, null, $3::jsonb, 'OWNERNOTE-CANARY') id`,
    [student, date, JSON.stringify(items.map((t) => ({ item_type: t, title: `${t} 항목`, internal_note: 'INTERNALNOTE-CANARY' })))])).id;
  if (publish) {
    const rev = (await one(`select source_revision from public.daily_learning_plans where id=$1`, [id])).source_revision;
    await db.query(`select public.admin_publish_learning_plan($1, $2)`, [id, rev]);
  }
  const rows = await all(`select id, item_type from public.daily_learning_plan_items where plan_id=$1 order by sort_order`, [id]);
  return { id, items: rows };
}
const confirm = (items, types) => db.query(`update public.daily_learning_plan_items set student_status='submitted', submitted_at=now(),
  teacher_status='confirmed', confirmed_at=now(), confirmed_by=$2 where id = any($1::uuid[])`, [items.filter((i) => types.includes(i.item_type)).map((i) => i.id), ADMIN]);

async function linkedStudent(name, profile) {
  const s = await seedClass(db, { name });
  await db.query(`update public.students set account_profile_id=$1, note='STUDENTNOTE-CANARY' where id=$2`, [profile, s.student]);
  await db.query(`update public.guardians set phone='010-9876-5432', name='보호자' where student_id=$1`, [s.student]);
  return s;
}

async function seedOverview() {
  const a = await linkedStudent('김하나', STUDENT_PROFILE);
  const ids = {};
  const add = async (key, start, end) => { ids[key] = await session(a.group, start, end); return attendanceOf(ids[key], a.student); };
  // Before the window (KST 10/23 23:00): excluded even though present.
  await mark(await add('old', '2099-10-23T14:00:00Z', '2099-10-23T14:50:00Z'), 'present', '2099-10-23T14:00:00Z');
  // Exactly the window start (KST 10/24 00:00): included.
  await mark(await add('edge', '2099-10-23T15:00:00Z', '2099-10-23T16:00:00Z'), 'present', '2099-10-23T15:00:00Z');
  await mark(await add('late', '2099-11-01T07:00:00Z', '2099-11-01T08:30:00Z'), 'late', '2099-11-01T07:20:00Z');
  await mark(await add('absent', '2099-11-05T07:00:00Z', '2099-11-05T08:30:00Z'), 'absent');
  await mark(await add('excused', '2099-11-08T07:00:00Z', '2099-11-08T08:30:00Z'), 'excused');
  await add('unmarked', '2099-11-10T07:00:00Z', '2099-11-10T08:30:00Z');
  await add('cancelledPast', '2099-11-12T07:00:00Z', '2099-11-12T08:30:00Z');
  await db.query(`select public.admin_cancel_class_session($1)`, [ids.cancelledPast]);
  // Ends exactly at NOW: a completed attendance target, no longer "next".
  await add('endsNow', '2099-11-20T02:00:00Z', '2099-11-20T03:00:00Z');
  // Future: a cancelled earlier one must not be shown; the real next is 11/21.
  await add('cancelledFuture', '2099-11-20T05:00:00Z', '2099-11-20T06:00:00Z');
  await db.query(`select public.admin_cancel_class_session($1)`, [ids.cancelledFuture]);
  await add('next', '2099-11-21T07:00:00Z', '2099-11-21T08:30:00Z');
  await add('later', '2099-11-25T07:00:00Z', '2099-11-25T08:30:00Z');

  const p0 = await plan(a.student, '2099-10-23', ['homework', 'redo']); // outside the window
  await confirm(p0.items, ['homework', 'redo']);
  const p1 = await plan(a.student, '2099-11-01', ['homework', 'redo', 'note']); // complete: note is ignored
  await confirm(p1.items, ['homework', 'redo']);
  await plan(a.student, '2099-11-02', ['homework', 'redo']); // planned, not complete
  const p3 = await plan(a.student, '2099-10-24', ['homework']); // window edge: complete
  await confirm(p3.items, ['homework']);
  await plan(a.student, '2099-11-03', ['note']); // note-only: not a plan day
  await plan(a.student, '2099-11-04', ['homework'], { publish: false }); // unpublished draft
  await plan(a.student, '2099-11-21', ['homework', 'redo']); // tomorrow (KST): excluded
  await plan(a.student, '2099-11-20', ['carryover']); // today (KST): included, pending
  return { a, ids };
}

describe('student portal overview authorization', () => {
  it('is SECURITY DEFINER with an empty search_path and callable only by authenticated', async () => {
    await boot({ supabaseDefaultPrivileges: true });
    const p = await one(`select has_function_privilege('anon', $1, 'execute') a, has_function_privilege('authenticated', $1, 'execute') u,
      has_function_privilege('service_role', $1, 'execute') s, has_function_privilege('public', $1, 'execute') pub, p.prosecdef d,
      array_to_string(p.proconfig, ',') cfg from pg_proc p where p.oid = $1::regprocedure`, ['public.student_portal_overview()']);
    expect(p).toEqual({ a: false, u: true, s: false, pub: false, d: true, cfg: 'search_path=""' });
    for (const role of ['anon', 'service_role']) {
      await db.exec(`set role ${role}`);
      await expect(db.query(`select public.student_portal_overview()`)).rejects.toThrow(/permission denied/);
      await db.exec(`reset role`);
    }
    await expect(as({ uid: null, admin: false }, () => db.query(`select public.student_portal_overview()`))).rejects.toThrow(/login required/);
  }, 120_000);

  it('returns only {status: unlinked} for admins, unlinked, suspended, PIN-change-pending and inactive students', async () => {
    await boot();
    const { a } = await seedOverview();
    // Admin profile (not a student role) and an unlinked student profile.
    expect(await overviewAt({ uid: ADMIN, admin: true })).toEqual({ status: 'unlinked' });
    expect(await overviewAt(OTHER)).toEqual({ status: 'unlinked' });
    expect((await overviewAt(STUDENT)).status).toBe('ready');

    await db.query(`update public.profiles set suspended_at=now() where id=$1`, [STUDENT_PROFILE]);
    expect(await overviewAt(STUDENT)).toEqual({ status: 'unlinked' });
    await db.query(`update public.profiles set suspended_at=null, must_change_pin=true where id=$1`, [STUDENT_PROFILE]);
    expect(await overviewAt(STUDENT)).toEqual({ status: 'unlinked' });
    await db.query(`update public.profiles set must_change_pin=false where id=$1`, [STUDENT_PROFILE]);
    for (const status of ['paused', 'withdrawn']) {
      await db.query(`update public.students set status=$2 where id=$1`, [a.student, status]);
      expect(await overviewAt(STUDENT)).toEqual({ status: 'unlinked' });
    }
    await db.query(`update public.students set status='returning' where id=$1`, [a.student]);
    expect((await overviewAt(STUDENT)).status).toBe('ready');
    // A name match never links anything.
    await db.query(`update public.profiles set name='김하나' where id=$1`, [OTHER_PROFILE]);
    expect(await overviewAt(OTHER)).toEqual({ status: 'unlinked' });
  }, 120_000);
});

describe('student portal overview contents', () => {
  it('summarizes exactly the caller’s 28-day KST window with an exact key allowlist', async () => {
    await boot();
    const { a, ids } = await seedOverview();
    // students.id is a different UUID from the auth profile id; the bridge is account_profile_id.
    expect(a.student).not.toBe(STUDENT_PROFILE);
    const v = await overviewAt(STUDENT);
    expect(Object.keys(v).sort()).toEqual(['as_of_date', 'attendance', 'from_date', 'next_session', 'plans', 'redo', 'status', 'window_days']);
    expect(v).toMatchObject({ status: 'ready', as_of_date: '2099-11-20', from_date: '2099-10-24', window_days: 28 });
    expect(Object.keys(v.next_session).sort()).toEqual(['ends_at', 'starts_at']);
    expect(new Date(v.next_session.starts_at).toISOString()).toBe('2099-11-21T07:00:00.000Z');
    expect(new Date(v.next_session.ends_at).toISOString()).toBe('2099-11-21T08:30:00.000Z');
    // Only finalized attendance states count. Past scheduled/unmarked rows do not become silent absences.
    expect(v.attendance).toEqual({ eligible: 4, attended: 2, late: 1, absent: 1, excused: 1 });
    // 10/24, 11/01, 11/02, 11/20 are plan days; 10/24 and 11/01 fully confirmed.
    expect(v.plans).toEqual({ planned_days: 4, completed_days: 2 });
    expect(v.redo).toEqual({ confirmed: 1, total: 2 });

    const text = JSON.stringify(v);
    for (const canary of [a.student, STUDENT_PROFILE, ...Object.values(ids), '김하나', '보호자', '9876', 'OWNERNOTE', 'INTERNALNOTE', 'STUDENTNOTE', '항목']) {
      expect(text).not.toContain(canary);
    }
  }, 120_000);

  it('shows an in-progress lesson as next until it ends, and moves across the KST midnight boundary', async () => {
    await boot();
    await seedOverview();
    // During the 11/20 02:00–03:00Z lesson it is still the next one.
    const during = await overviewAt(STUDENT, '2099-11-20T02:30:00Z');
    expect(new Date(during.next_session.starts_at).toISOString()).toBe('2099-11-20T02:00:00.000Z');
    expect(during.attendance.eligible).toBe(4);
    // 14:59:59Z is still 11/20 KST; 15:00Z is 11/21 KST and 11/21 plan becomes in-window, 10/24 leaves.
    const beforeMidnight = await overviewAt(STUDENT, '2099-11-20T14:59:59Z');
    expect(beforeMidnight).toMatchObject({ as_of_date: '2099-11-20', from_date: '2099-10-24', plans: { planned_days: 4, completed_days: 2 } });
    const afterMidnight = await overviewAt(STUDENT, '2099-11-20T15:00:00Z');
    expect(afterMidnight).toMatchObject({ as_of_date: '2099-11-21', from_date: '2099-10-25', plans: { planned_days: 4, completed_days: 1 } });
    expect(afterMidnight.redo).toEqual({ confirmed: 1, total: 3 });
    expect(afterMidnight.attendance).toMatchObject({ eligible: 3, attended: 1 });
    // Nothing scheduled any more.
    const far = await overviewAt(STUDENT, '2099-12-31T00:00:00Z');
    expect(far.next_session).toBeNull();
  }, 120_000);

  it('never mixes another student’s lessons, plans or redo items into the caller’s summary', async () => {
    await boot();
    await seedOverview();
    const b = await linkedStudent('박둘', OTHER_PROFILE);
    const bSession = await session(b.group, '2099-11-20T04:00:00Z', '2099-11-20T05:00:00Z'); // earlier than A's next
    const bPast = await session(b.group, '2099-11-11T07:00:00Z', '2099-11-11T08:00:00Z');
    await mark(await attendanceOf(bPast, b.student), 'absent');
    const bp = await plan(b.student, '2099-11-05', ['homework', 'redo', 'redo']);
    await confirm(bp.items, ['homework', 'redo']);

    const va = await overviewAt(STUDENT);
    expect(new Date(va.next_session.starts_at).toISOString()).toBe('2099-11-21T07:00:00.000Z');
    expect(va.attendance).toEqual({ eligible: 4, attended: 2, late: 1, absent: 1, excused: 1 });
    expect(va.plans).toEqual({ planned_days: 4, completed_days: 2 });
    expect(va.redo).toEqual({ confirmed: 1, total: 2 });
    const vb = await overviewAt(OTHER);
    expect(new Date(vb.next_session.starts_at).toISOString()).toBe('2099-11-20T04:00:00.000Z');
    expect(vb.attendance).toEqual({ eligible: 1, attended: 0, late: 0, absent: 1, excused: 0 });
    expect(vb.plans).toEqual({ planned_days: 1, completed_days: 1 });
    expect(vb.redo).toEqual({ confirmed: 2, total: 2 });
    expect(JSON.stringify(vb)).not.toContain(bSession);
  }, 120_000);

  it('returns zero denominators (not fabricated rates) for a linked student with no records', async () => {
    await boot();
    await linkedStudent('새학생', STUDENT_PROFILE);
    expect(await overviewAt(STUDENT)).toEqual({
      status: 'ready', as_of_date: '2099-11-20', from_date: '2099-10-24', window_days: 28, next_session: null,
      attendance: { eligible: 0, attended: 0, late: 0, absent: 0, excused: 0 },
      plans: { planned_days: 0, completed_days: 0 }, redo: { confirmed: 0, total: 0 },
    });
  }, 120_000);
});

// ── share fixtures ────────────────────────────────────────────────────────────
const START = '2099-11-18T07:00:00Z';
const END = '2099-11-18T08:30:00Z';
const DURING = '2099-11-18T07:10:00Z';
const DAY = '2099-11-18';
const PHONE = '010-9876-5432';
const ISSUED = '2099-11-18T10:00:00Z';
let reqN = 0;
const rid = () => `00000000-0000-4000-8000-${String(++reqN).padStart(12, '0')}`;

async function bootReports(opts) {
  await boot(opts);
  const rev = (await one(`select public.admin_session_pilot_setting() as v`)).v.revision;
  await db.query(`select public.admin_set_session_pilot_enabled(true, $1)`, [rev]);
  await db.query(`select public.admin_approve_message_template('daily_report')`);
}
async function reportFor(name, profile) {
  const s = await seedClass(db, { name });
  await db.query(`select public.admin_create_class_session($1, $2, $3, 8)`, [s.group, START, END]);
  await db.query(`update public.students set account_profile_id=$1 where id=$2`, [profile, s.student]);
  await db.query(`update public.guardians set phone=$1, name='보호자이름' where student_id=$2 and is_primary`, [PHONE, s.student]);
  const c = await as({ uid: profile, admin: false }, async () => (await one(
    `select private.session_pilot_checkin_at($1, 'partial', 'stuck_problem', 'first_line', null, null, '3, 7-2', 40, $2::timestamptz) as v`, [rid(), DURING])).v);
  await db.query(`select private.session_intervention_at($1, $2, 'p.31까지', 'condition', 'BLOCKEDNOTE-CANARY', 'needs_help', '7번', 'p.32', $3::timestamptz)`, [rid(), c.checkin_id, DURING]);
  const d = (await one(`select public.admin_create_or_get_daily_report_draft($1) as v`, [c.checkin_id])).v;
  return { s, checkinId: c.checkin_id, draft: d };
}
async function approvedReport(name = '김하나', profile = STUDENT_PROFILE, body = '[시퀀스 수학] 김하나 학생 11월 18일 수업 리포트\n- 오늘 진행: p.31까지') {
  const r = await reportFor(name, profile);
  const e = (await one(`select public.admin_update_daily_report_draft($1, 1, $2) as v`, [r.draft.message_id, body])).v;
  await db.query(`select public.admin_approve_daily_report($1, $2, $3)`, [r.draft.message_id, e.revision, e.body_hash]);
  return { ...r, id: r.draft.message_id, revision: e.revision, hash: e.body_hash, body };
}
const issueAt = (id, rev, hash, expires = null, at = ISSUED) =>
  one(`select private.issue_daily_report_share_at($1, $2, $3, $4::timestamptz, $5::timestamptz) v`, [id, rev, hash, expires, at]).then((r) => r.v);
const issue = (id, rev, hash, expires = null) =>
  one(`select public.admin_issue_daily_report_share($1, $2, $3, $4::timestamptz) v`, [id, rev, hash, expires]).then((r) => r.v);
const readAt = (token, at = '2099-11-19T00:00:00Z') => one(`select private.read_shared_daily_report_at($1, $2::timestamptz) v`, [token, at]).then((r) => r.v);
const shares = (id) => all(`select * from private.daily_report_shares where message_id=$1 order by created_at, id`, [id]);
const UNAVAILABLE = { status: 'unavailable' };

describe('share catalog and privileges', () => {
  it('keeps the share table and every new private helper unreachable; grants each public RPC to exactly its role', async () => {
    await boot({ supabaseDefaultPrivileges: true });
    const t = await one(`select
      has_table_privilege('anon', 'private.daily_report_shares', 'select,insert,update,delete') a,
      has_table_privilege('authenticated', 'private.daily_report_shares', 'select,insert,update,delete') u,
      has_table_privilege('service_role', 'private.daily_report_shares', 'select,insert,update,delete') s,
      has_table_privilege('public', 'private.daily_report_shares', 'select,insert,update,delete') pub`);
    expect(t).toEqual({ a: false, u: false, s: false, pub: false });
    const cols = (await all(`select column_name from information_schema.columns where table_schema='private' and table_name='daily_report_shares' order by ordinal_position`)).map((c) => c.column_name);
    expect(cols).toEqual(['id', 'message_id', 'revision', 'body_hash', 'token_hash', 'expires_at', 'revoked_at', 'use_count', 'first_used_at', 'last_used_at', 'created_by', 'created_at', 'issued_via']);

    const RPC = {
      'admin_issue_daily_report_share(uuid,integer,text,timestamp with time zone)': { a: false, u: true },
      'admin_revoke_daily_report_shares(uuid)': { a: false, u: true },
      'read_shared_daily_report(text)': { a: true, u: false },
      'student_portal_overview()': { a: false, u: true },
    };
    for (const [sig, want] of Object.entries(RPC)) {
      const p = await one(`select has_function_privilege('anon', $1, 'execute') a, has_function_privilege('authenticated', $1, 'execute') u,
        has_function_privilege('service_role', $1, 'execute') s, has_function_privilege('public', $1, 'execute') pub, p.prosecdef d,
        array_to_string(p.proconfig, ',') cfg from pg_proc p where p.oid = $1::regprocedure`, ['public.' + sig]);
      expect([sig, p]).toEqual([sig, { ...want, s: false, pub: false, d: true, cfg: 'search_path=""' }]);
    }
    const helpers = await all(`select p.oid::regprocedure::text sig, array_to_string(p.proconfig, ',') cfg,
      has_function_privilege('anon', p.oid, 'execute') a, has_function_privilege('authenticated', p.oid, 'execute') u,
      has_function_privilege('service_role', p.oid, 'execute') s, has_function_privilege('public', p.oid, 'execute') pub
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='private'
      and p.proname in ('student_portal_overview_at', 'guard_daily_report_share', 'daily_report_share_token_valid', 'daily_report_share_token_hash',
        'daily_report_share_new_token', 'issue_daily_report_share_at', 'revoke_daily_report_shares_at', 'read_shared_daily_report_at')`);
    expect(helpers).toHaveLength(8);
    for (const h of helpers) expect([h.sig, h]).toEqual([h.sig, { ...h, cfg: 'search_path=""', a: false, u: false, s: false, pub: false }]);
    // pgcrypto lives outside public, so no new anon-callable public functions appear.
    expect((await one(`select n.nspname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where p.proname='gen_random_bytes'`)).nspname).toBe('extensions');

    for (const role of ['anon', 'authenticated', 'service_role']) {
      await db.exec(`set role ${role}`);
      await expect(db.query(`select * from private.daily_report_shares`)).rejects.toThrow(/permission denied/);
      await expect(db.query(`select private.daily_report_share_token_hash('x')`)).rejects.toThrow(/permission denied/);
      await db.exec(`reset role`);
    }
    // Row delete and statement truncate guards preserve use/revocation history. An empty DELETE
    // fires no row trigger, so verify both trigger definitions and exercise the statement guard.
    const guards = await all(`select tgname from pg_trigger where tgrelid='private.daily_report_shares'::regclass and not tgisinternal order by tgname`);
    expect(guards.map((x) => x.tgname)).toEqual(['guard_daily_report_shares', 'guard_daily_report_shares_truncate']);
    await expect(db.exec(`truncate private.daily_report_shares`)).rejects.toThrow(/history is immutable/);
  }, 120_000);
});

describe('admin_issue_daily_report_share', () => {
  it('is admin only', async () => {
    await bootReports({ supabaseDefaultPrivileges: true });
    const r = await approvedReport();
    for (const actor of [STUDENT, { uid: null, admin: true }, { uid: null, admin: false }]) {
      await expect(as(actor, () => issue(r.id, r.revision, r.hash))).rejects.toThrow(/admin required/);
      await expect(as(actor, () => db.query(`select public.admin_revoke_daily_report_shares($1)`, [r.id]))).rejects.toThrow(/admin required/);
    }
    for (const role of ['anon', 'service_role']) {
      await db.exec(`set role ${role}`);
      await expect(issue(r.id, r.revision, r.hash)).rejects.toThrow(/permission denied/);
      await db.exec(`reset role`);
    }
    await db.exec(`set role authenticated`);
    const ok = await issue(r.id, r.revision, r.hash);
    await db.exec(`reset role`);
    expect(ok.token).toMatch(TOKEN_RE);
    expect(await shares(r.id)).toHaveLength(1);
  }, 120_000);

  it('accepts only an approved-or-later daily report at the exact revision and body hash', async () => {
    await bootReports();
    const draft = await reportFor('초안학생', STUDENT_PROFILE);
    await expect(issueAt(draft.draft.message_id, 1, draft.draft.body_hash)).rejects.toThrow(/approved daily report required/);
    const r = await approvedReport('승인학생', OTHER_PROFILE);
    await expect(issueAt(r.id, r.revision + 1, r.hash)).rejects.toMatchObject({ code: '40001' });
    await expect(issueAt(r.id, r.revision - 1, r.hash)).rejects.toMatchObject({ code: '40001' });
    await expect(issueAt(r.id, r.revision, sha('other'))).rejects.toMatchObject({ code: '40001' });
    await expect(issueAt(r.id, null, r.hash)).rejects.toMatchObject({ code: '22023' });
    await expect(issueAt(r.id, r.revision, null)).rejects.toMatchObject({ code: '22023' });
    await expect(issueAt('00000000-0000-4000-8000-ffffffffffff', 1, r.hash)).rejects.toThrow(/daily report not found/);
    // A non-daily-report message (attendance draft) is not shareable.
    const s = await seedClass(db, { name: '출결' });
    const sess = (await one(`select public.admin_create_class_session($1, $2, $3, 8) id`, [s.group, START, END])).id;
    await db.query(`update public.guardians set phone=$1 where student_id=$2`, [PHONE, s.student]);
    await db.query(`update public.attendance_records set status='absent' where class_session_id=$1`, [sess]);
    const other = await one(`select id from public.parent_messages where message_type='absent' limit 1`);
    expect(other).toBeTruthy();
    await expect(issueAt(other.id, 1, r.hash)).rejects.toThrow(/daily report not found/);
    // Cancelled after approval: no longer shareable.
    await db.query(`select public.admin_cancel_parent_message($1, 'approved')`, [r.id]);
    await expect(issueAt(r.id, r.revision, r.hash)).rejects.toThrow(/approved daily report required/);
    expect((await one(`select count(*)::int n from private.daily_report_shares`)).n).toBe(0);
    // The table itself refuses a share for a draft even from the owner.
    await expect(db.query(`insert into private.daily_report_shares (message_id, revision, body_hash, token_hash, expires_at, created_by)
      values ($1, 1, $2, $3, now() + interval '1 day', $4)`, [draft.draft.message_id, draft.draft.body_hash, sha('t'), ADMIN])).rejects.toThrow(/approved daily report revision required/);
  }, 120_000);

  it('shares queued/sent reports too, defaults to 14 days and refuses longer or past expiries', async () => {
    await bootReports();
    const r = await approvedReport();
    const d = await issueAt(r.id, r.revision, r.hash);
    expect(Object.keys(d).sort()).toEqual(['expires_at', 'token']);
    expect(new Date(d.expires_at).toISOString()).toBe('2099-12-02T10:00:00.000Z');
    const fourteen = '2099-12-02T10:00:00Z';
    expect(new Date((await issueAt(r.id, r.revision, r.hash, fourteen)).expires_at).toISOString()).toBe('2099-12-02T10:00:00.000Z');
    expect(new Date((await issueAt(r.id, r.revision, r.hash, '2099-11-21T10:00:00Z')).expires_at).toISOString()).toBe('2099-11-21T10:00:00.000Z');
    for (const bad of ['2099-12-02T10:00:01Z', ISSUED, '2099-11-18T09:59:59Z']) {
      await expect(issueAt(r.id, r.revision, r.hash, bad)).rejects.toMatchObject({ code: '22023' });
    }
    // Public wrapper: default = now() + 14 days exactly.
    const pub = await issue(r.id, r.revision, r.hash);
    const row = await one(`select (expires_at - created_at) = interval '14 days' as exact from private.daily_report_shares where token_hash=$1`, [sha(pub.token)]);
    expect(row.exact).toBe(true);
    await db.query(`select public.admin_publish_daily_report($1, $2, $3)`, [r.id, r.revision, r.hash]);
    expect((await issueAt(r.id, r.revision, r.hash)).token).toMatch(TOKEN_RE);
  }, 120_000);

  it('returns a 256-bit base64url token, stores only its sha256, and audits without token, hash, body, name or phone', async () => {
    await bootReports();
    const r = await approvedReport();
    const tokens = new Set();
    for (let i = 0; i < 5; i += 1) {
      const { token } = await issueAt(r.id, r.revision, r.hash);
      expect(token).toMatch(TOKEN_RE);
      expect(Buffer.from(token, 'base64url')).toHaveLength(32);
      tokens.add(token);
    }
    expect(tokens.size).toBe(5);
    const rows = await shares(r.id);
    expect(rows).toHaveLength(5);
    const stored = JSON.stringify(rows);
    for (const token of tokens) {
      expect(stored).not.toContain(token);
      expect(rows.some((x) => x.token_hash === sha(token))).toBe(true);
    }
    for (const row of rows) expect(row).toMatchObject({ message_id: r.id, revision: r.revision, body_hash: r.hash, created_by: ADMIN, use_count: 0 });
    const audit = await all(`select action, actor_id, actor_kind, after_data from public.operations_audit where entity='daily_report_share' order by id`);
    expect(audit).toHaveLength(5);
    expect(audit[0]).toMatchObject({ action: 'INSERT', actor_id: ADMIN, actor_kind: 'admin', after_data: { event: 'share_issued', revision: r.revision, revoked_previous: 0 } });
    const everything = JSON.stringify(await all(`select before_data, after_data from public.operations_audit`));
    for (const token of tokens) {
      expect(everything).not.toContain(token);
      expect(everything).not.toContain(sha(token));
    }
    for (const canary of ['김하나', PHONE, '9876', '보호자이름', 'p.31까지']) expect(JSON.stringify(audit)).not.toContain(canary);
  }, 120_000);

  it('re-issuing revokes every earlier link; explicit revoke closes all links of the message only', async () => {
    await bootReports();
    const r = await approvedReport();
    const other = await approvedReport('박둘', OTHER_PROFILE, '[시퀀스 수학] 박둘 학생 리포트');
    const first = await issueAt(r.id, r.revision, r.hash);
    const second = await issueAt(r.id, r.revision, r.hash, null, '2099-11-18T11:00:00Z');
    const kept = await issueAt(other.id, other.revision, other.hash);
    const rows = await shares(r.id);
    expect(rows.map((x) => x.revoked_at === null)).toEqual([false, true]);
    expect(await readAt(first.token)).toEqual(UNAVAILABLE);
    expect((await readAt(second.token)).status).toBe('ready');
    expect((await one(`select public.admin_revoke_daily_report_shares($1) v`, [r.id])).v).toEqual({ result: 'revoked', revoked_count: 1 });
    expect(await readAt(second.token)).toEqual(UNAVAILABLE);
    expect((await readAt(kept.token)).status).toBe('ready');
    // Revocation is final even for the owner.
    await expect(db.query(`update private.daily_report_shares set revoked_at=null where message_id=$1`, [r.id])).rejects.toThrow(/final/);
    await expect(db.query(`update private.daily_report_shares set token_hash=$2 where message_id=$1`, [r.id, sha('x')])).rejects.toThrow(/immutable/);
  }, 120_000);
});

describe('read_shared_daily_report', () => {
  it('lets anon read exactly the approved revision with a narrow allowlist', async () => {
    await bootReports({ supabaseDefaultPrivileges: true });
    const r = await approvedReport();
    const { token } = await issueAt(r.id, r.revision, r.hash);
    await db.exec(`set role anon`);
    const v = (await one(`select public.read_shared_daily_report($1) v`, [token])).v;
    await expect(db.query(`select public.admin_issue_daily_report_share($1, 1, $2)`, [r.id, r.hash])).rejects.toThrow(/permission denied/);
    await expect(db.query(`select private.read_shared_daily_report_at($1, now())`, [token])).rejects.toThrow(/permission denied/);
    await db.exec(`reset role`);
    expect(Object.keys(v).sort()).toEqual(['approved_at', 'lesson_date', 'rendered_body', 'revision', 'status', 'student_display_name']);
    expect(v).toMatchObject({ status: 'ready', student_display_name: '김하나', lesson_date: DAY, rendered_body: r.body, revision: r.revision });
    expect(Number.isFinite(Date.parse(v.approved_at))).toBe(true);
    const text = JSON.stringify(v);
    for (const canary of [r.id, r.s.student, r.checkinId, STUDENT_PROFILE, PHONE, '010-', '보호자이름', 'BLOCKEDNOTE', 'dry_run', 'provider', 'recipient', 'source', 'guardian', r.hash]) {
      expect(text).not.toContain(canary);
    }
  }, 120_000);

  it('gives one indistinguishable result for unknown, malformed, whitespace-padded, expired, revoked or changed links', async () => {
    await bootReports();
    const r = await approvedReport();
    const { token, expires_at: expiresAt } = await issueAt(r.id, r.revision, r.hash);
    const other = (await issueAt(r.id, r.revision, r.hash, null, '2099-11-18T09:00:00Z')).token; // revokes `token`
    const live = other;
    expect((await readAt(live)).status).toBe('ready');
    expect(await readAt(token)).toEqual(UNAVAILABLE);
    const flipLast = live.slice(0, 42) + (live[42] === 'A' ? 'E' : 'A');
    const flipFirst = (live[0] === 'a' ? 'b' : 'a') + live.slice(1);
    const bad = [null, '', ' ', live + ' ', ' ' + live, live + '\n', `${live}=`, live.slice(0, 42), live + 'A', flipLast, flipFirst,
      live.slice(0, 42) + 'B', live.slice(0, 10) + '+' + live.slice(11), live.slice(0, 10) + '/' + live.slice(11), 'A'.repeat(43), sha(live)];
    for (const t of bad) expect([t, await readAt(t)]).toEqual([t, UNAVAILABLE]);

    // Expiry is exclusive.
    const fresh = await issueAt(r.id, r.revision, r.hash, '2099-11-19T10:00:00Z', '2099-11-18T12:00:00Z');
    expect((await readAt(fresh.token, '2099-11-19T09:59:59Z')).status).toBe('ready');
    expect(await readAt(fresh.token, '2099-11-19T10:00:00Z')).toEqual(UNAVAILABLE);
    expect(expiresAt).toBeTruthy();
  }, 120_000);

  it('refuses when the message no longer matches the shared revision or is cancelled', async () => {
    await bootReports();
    const r = await approvedReport();
    const { token } = await issueAt(r.id, r.revision, r.hash);
    expect((await readAt(token)).status).toBe('ready');
    // A tampered share hash (owner, guard bypassed) no longer matches the message.
    await db.exec(`alter table private.daily_report_shares disable trigger user`);
    await db.query(`update private.daily_report_shares set body_hash=$2 where token_hash=$1`, [sha(token), sha('other')]);
    await db.exec(`alter table private.daily_report_shares enable trigger user`);
    expect(await readAt(token)).toEqual(UNAVAILABLE);
    const again = await issueAt(r.id, r.revision, r.hash);
    expect((await readAt(again.token)).status).toBe('ready');
    await db.query(`select public.admin_cancel_parent_message($1, 'approved')`, [r.id]);
    expect(await readAt(again.token)).toEqual(UNAVAILABLE);
  }, 120_000);

  it('still opens after dry-run publication and delivery, with the same approved body', async () => {
    await bootReports();
    const r = await approvedReport();
    const { token } = await issueAt(r.id, r.revision, r.hash);
    await db.query(`select public.admin_publish_daily_report($1, $2, $3)`, [r.id, r.revision, r.hash]);
    const claims = (await one(`select private.claim_parent_messages_at('dry_run', 10, $1::timestamptz) c`, ['2099-11-18T11:00:00Z'])).c;
    const mine = claims.find((c) => c.message_id === r.id);
    await db.query(`select private.record_delivery_result_at($1, $2, $3, 'sent', 'dry_run', $4, true, $5::timestamptz)`,
      [r.id, mine.attempt_no, mine.claim_nonce, 'dry-run:share', '2099-11-18T11:00:01Z']);
    expect((await one(`select status from public.parent_messages where id=$1`, [r.id])).status).toBe('sent');
    expect(await readAt(token)).toMatchObject({ status: 'ready', rendered_body: r.body, revision: r.revision });
  }, 120_000);

  it('counts uses only on success', async () => {
    await bootReports();
    const r = await approvedReport();
    const { token } = await issueAt(r.id, r.revision, r.hash, '2099-11-20T00:00:00Z');
    const usage = async () => one(`select use_count, first_used_at, last_used_at from private.daily_report_shares where token_hash=$1`, [sha(token)]);
    expect(await usage()).toEqual({ use_count: 0, first_used_at: null, last_used_at: null });
    await readAt(token + ' ');
    await readAt(token, '2099-11-21T00:00:00Z'); // expired
    expect((await usage()).use_count).toBe(0);
    await readAt(token, '2099-11-19T01:00:00Z');
    await readAt(token, '2099-11-19T02:00:00Z');
    const u = await usage();
    expect(u.use_count).toBe(2);
    expect(u.first_used_at.toISOString()).toBe('2099-11-19T01:00:00.000Z');
    expect(u.last_used_at.toISOString()).toBe('2099-11-19T02:00:00.000Z');
    await db.query(`select public.admin_revoke_daily_report_shares($1)`, [r.id]);
    await readAt(token, '2099-11-19T03:00:00Z');
    expect((await usage()).use_count).toBe(2);
    // Reads write no audit rows.
    expect((await one(`select count(*)::int n from public.operations_audit where entity='daily_report_share' and after_data->>'event' not in ('share_issued', 'share_revoked')`)).n).toBe(0);
  }, 120_000);
});
