import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createOpsDb, seedClass, asActor, OPS_MIGRATIONS, ADMIN, STUDENT_PROFILE, OTHER_PROFILE } from './helpers/ops-db.js';

// Phase 3 "수업기록 → 데일리 리포트": executable migration against the full ops chain.
const MIGRATION = '20261207000000_daily_report.sql';

const START = '2099-11-18T07:00:00Z';
const END = '2099-11-18T08:30:00Z';
const DURING = '2099-11-18T07:10:00Z';
const LATER = '2099-11-18T08:20:00Z';
const DAY = '2099-11-18';
const PHONE = '010-9876-5432';
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

let db;
afterEach(async () => { if (db) await db.close(); db = null; });

const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
const as = async (actor, fn) => {
  await asActor(db, actor);
  try { return await fn(); } finally { await asActor(db); }
};

async function boot(opts) {
  db = await createOpsDb(OPS_MIGRATIONS.includes(MIGRATION) ? OPS_MIGRATIONS : [...OPS_MIGRATIONS, MIGRATION], opts);
  await asActor(db);
  const rev = (await one(`select public.admin_session_pilot_setting() as v`)).v.revision;
  await db.query(`select public.admin_set_session_pilot_enabled(true, $1)`, [rev]);
}

async function addStudent(name, profile, { phone = PHONE } = {}) {
  const s = await seedClass(db, { name });
  const session = (await one(`select public.admin_create_class_session($1, $2, $3, 8) as id`, [s.group, START, END])).id;
  const attendance = (await one(`select id from public.attendance_records where class_session_id=$1`, [session])).id;
  await db.query(`update public.students set account_profile_id=$1 where id=$2`, [profile, s.student]);
  await db.query(`update public.guardians set phone=$1 where student_id=$2 and is_primary`, [phone, s.student]);
  return { ...s, session, attendance };
}
const publishPlan = async (s) => {
  const plan = (await one(`select public.admin_save_learning_plan_draft($1, $2::date, $3, $4::jsonb, $5) as id`,
    [s.student, DAY, s.session, JSON.stringify([{ item_type: 'homework', title: '숙제 p.30' }]), 'OWNERNOTE-CANARY'])).id;
  const rev = (await one(`select source_revision from public.daily_learning_plans where id=$1`, [plan])).source_revision;
  await db.query(`select public.admin_publish_learning_plan($1, $2)`, [plan, rev]);
  return { plan, rev };
};
let reqN = 0;
const rid = () => `00000000-0000-4000-8000-${String(++reqN).padStart(12, '0')}`;
const checkin = (profile, { revision = null, response = null, refs = '3, 7-2', homework = 'partial', focus = 'stuck_problem' } = {}) =>
  as({ uid: profile, admin: false }, async () => (await one(
    `select private.session_pilot_checkin_at($1, $2, $3, 'first_line', $4, $5, $6, 40, $7::timestamptz) as v`,
    [rid(), homework, focus, revision, response, refs, DURING])).v);
const checkout = (profile, { goal = 'partial', redo = 'success', next = '8, 9' } = {}) =>
  as({ uid: profile, admin: false }, async () => (await one(
    `select private.session_pilot_checkout_at($1, $2, $3, $4, $5::timestamptz) as v`, [rid(), goal, redo, next, LATER])).v);
const intervene = async (checkinId, patch = {}, at = DURING) => {
  const p = { progress: 'p.31까지', blocked: 'condition', note: 'BLOCKEDNOTE-CANARY', redo: 'needs_help', next: '7번 조건 표시부터', homework: 'p.32 1~5번', ...patch };
  return (await one(`select private.session_intervention_at($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz) as v`,
    [rid(), checkinId, p.progress, p.blocked, p.note, p.redo, p.next, p.homework, at])).v;
};
const create = async (checkinId) => (await one(`select public.admin_create_or_get_daily_report_draft($1) as v`, [checkinId])).v;
const update = async (id, rev, body) => (await one(`select public.admin_update_daily_report_draft($1, $2, $3) as v`, [id, rev, body])).v;
const regenerate = async (id, rev) => (await one(`select public.admin_regenerate_daily_report_draft($1, $2) as v`, [id, rev])).v;
const preview = async (id) => (await one(`select public.admin_daily_report_preview($1) as v`, [id])).v;
const approve = async (id, rev, hash) => (await one(`select public.admin_approve_daily_report($1, $2, $3) as v`, [id, rev, hash])).v;
const publish = async (id, rev, hash) => (await one(`select public.admin_publish_daily_report($1, $2, $3) as v`, [id, rev, hash])).v;
const approveTemplate = () => db.query(`select public.admin_approve_message_template('daily_report')`);
const message = async (id) => one(`select * from public.parent_messages where id=$1`, [id]);
const reportCount = async () => (await one(`select count(*)::int n from public.parent_messages where message_type='daily_report'`)).n;
const recipientCount = async () => (await one(`select count(*)::int n from private.parent_message_recipients r join public.parent_messages m on m.id=r.message_id where m.message_type='daily_report'`)).n;

async function fullSource({ plan = true } = {}) {
  const s = await addStudent('김하나', STUDENT_PROFILE);
  let rev = null;
  if (plan) rev = (await publishPlan(s)).rev;
  const c = await checkin(STUDENT_PROFILE, plan ? { revision: rev, response: 'confirm' } : {});
  return { s, checkinId: c.checkin_id };
}

describe('daily report migration shape', () => {
  it('extends message type checks additively and seeds one unapproved daily_report template', async () => {
    await boot();
    const t = await one(`select template_code, message_type, approved, approved_at from public.message_templates where message_type='daily_report'`);
    expect(t).toEqual({ template_code: 'daily_report', message_type: 'daily_report', approved: false, approved_at: null });
    // Existing values remain valid; unknown values are still rejected.
    for (const type of ['present', 'late', 'missing', 'absent', 'checkout', 'makeup_offer']) {
      expect((await one(`select count(*)::int n from public.message_templates where message_type=$1`, [type])).n).toBe(1);
    }
    await expect(db.query(`insert into public.message_templates (template_code, message_type, body) values ('bogus_type', 'bogus', 'x')`)).rejects.toThrow(/check/);
    const cols = await all(`select column_name, is_nullable from information_schema.columns where table_schema='public' and table_name='parent_messages'
      and column_name in ('session_checkin_id', 'daily_report_revision', 'daily_report_body_hash', 'daily_report_source_hash') order by column_name`);
    expect(cols.map((c) => [c.column_name, c.is_nullable])).toEqual([
      ['daily_report_body_hash', 'YES'], ['daily_report_revision', 'YES'], ['daily_report_source_hash', 'YES'], ['session_checkin_id', 'YES'],
    ]);
    const idx = await one(`select indexdef from pg_indexes where indexname='parent_messages_daily_report_checkin_key'`);
    expect(idx.indexdef).toMatch(/UNIQUE INDEX .*\(session_checkin_id\) WHERE \(message_type = 'daily_report'::text\)/);
  }, 120_000);

  it('grants the RPCs only to authenticated, SECURITY DEFINER with an empty search_path; helpers stay private', async () => {
    await boot({ supabaseDefaultPrivileges: true });
    const RPC = [
      'admin_create_or_get_daily_report_draft(uuid)', 'admin_update_daily_report_draft(uuid,integer,text)',
      'admin_regenerate_daily_report_draft(uuid,integer)', 'admin_daily_report_preview(uuid)',
      'admin_approve_daily_report(uuid,integer,text)', 'admin_publish_daily_report(uuid,integer,text)',
      'admin_daily_report_queue_status(date)',
    ];
    for (const sig of RPC) {
      const p = await one(`select has_function_privilege('anon', $1, 'execute') a, has_function_privilege('authenticated', $1, 'execute') u,
        has_function_privilege('service_role', $1, 'execute') s, has_function_privilege('public', $1, 'execute') pub, p.prosecdef d,
        array_to_string(p.proconfig, ',') cfg from pg_proc p where p.oid = $1::regprocedure`, ['public.' + sig]);
      expect([sig, p]).toEqual([sig, { a: false, u: true, s: false, pub: false, d: true, cfg: 'search_path=""' }]);
    }
    const helpers = await all(`select p.oid::regprocedure::text sig, array_to_string(p.proconfig, ',') cfg,
      has_function_privilege('anon', p.oid, 'execute') a, has_function_privilege('authenticated', p.oid, 'execute') u,
      has_function_privilege('service_role', p.oid, 'execute') s, has_function_privilege('public', p.oid, 'execute') pub
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='private' and p.proname like 'daily_report%'`);
    expect(helpers.length).toBeGreaterThan(0);
    for (const h of helpers) expect([h.sig, h]).toEqual([h.sig, { ...h, cfg: 'search_path=""', a: false, u: false, s: false, pub: false }]);
    expect((await one(`select has_table_privilege('authenticated', 'private.parent_message_recipients', 'select') v`)).v).toBe(false);
  }, 120_000);
});

describe('daily report authorization', () => {
  it('denies anon, students, null uid and service role for every RPC', async () => {
    await boot({ supabaseDefaultPrivileges: true });
    const { checkinId } = await fullSource();
    const draft = await create(checkinId);
    const calls = [
      [`select public.admin_create_or_get_daily_report_draft($1)`, [checkinId]],
      [`select public.admin_update_daily_report_draft($1, 1, 'x')`, [draft.message_id]],
      [`select public.admin_regenerate_daily_report_draft($1, 1)`, [draft.message_id]],
      [`select public.admin_daily_report_preview($1)`, [draft.message_id]],
      [`select public.admin_approve_daily_report($1, 1, $2)`, [draft.message_id, draft.body_hash]],
      [`select public.admin_publish_daily_report($1, 1, $2)`, [draft.message_id, draft.body_hash]],
      [`select public.admin_daily_report_queue_status($1::date)`, [DAY]],
    ];
    for (const [sql, params] of calls) {
      for (const actor of [{ uid: STUDENT_PROFILE, admin: false }, { uid: null, admin: true }, { uid: null, admin: false }]) {
        await expect(as(actor, () => db.query(sql, params))).rejects.toThrow(/admin required/);
      }
      for (const role of ['anon', 'service_role']) {
        await db.exec(`set role ${role}`);
        await expect(db.query(sql, params)).rejects.toThrow(/permission denied/);
        await db.exec(`reset role`);
      }
    }
    await db.exec(`set role authenticated`);
    expect((await one(`select public.admin_daily_report_preview($1) as v`, [draft.message_id])).v.message_id).toBe(draft.message_id);
    await expect(db.query(`select * from private.parent_message_recipients`)).rejects.toThrow(/permission denied/);
    await expect(db.query(`update public.parent_messages set rendered_body='x'`)).rejects.toThrow(/permission denied/);
    await db.exec(`reset role`);
  }, 120_000);
});

describe('daily report draft assembly', () => {
  it('assembles a deterministic Korean draft from checkin + latest intervention + checkout + plan without internal fields', async () => {
    await boot();
    const { s, checkinId } = await fullSource();
    await db.query(`update public.students set note='STUDENTNOTE-CANARY' where id=$1`, [s.student]);
    await db.query(`update public.guardians set name='보호자' where student_id=$1`, [s.student]);
    await intervene(checkinId, { progress: '오래된 진행', next: '오래된 다음', homework: '오래된 숙제' }, '2099-11-18T07:05:00Z');
    await intervene(checkinId, {}, '2099-11-18T07:40:00Z');
    await checkout(STUDENT_PROFILE);
    const before = await all(`select count(*)::int n from public.session_interventions union all select count(*)::int from public.session_checkouts union all select count(*)::int from public.session_checkins`);

    const d = await create(checkinId);
    expect(d).toMatchObject({
      result: 'created', checkin_id: checkinId, student_id: s.student, student_label: '김하나', lesson_date: DAY,
      status: 'draft', revision: 1, recipient_label: '보호자', recipient_phone_last4: '5432', recipient_ready: true,
      template_approved: false, source_changed: false, dry_run_expected: true,
    });
    expect(d.body_hash).toBe(sha(d.rendered_body));
    expect(d.rendered_body).toBe([
      '[시퀀스 수학] 김하나 학생 11월 18일 수업 리포트',
      '- 숙제(학생 체크): 일부 완료',
      '- 오늘 먼저 할 것(학생 선택): 막힌 문제',
      '- 학습 계획: 확인 후 진행',
      '- 확인할 문제(학생 입력): 3, 7-2',
      '- 오늘 진행: p.31까지',
      '- 마무리 목표(학생 체크): 일부 완료',
      '- 다음 시간 첫 할 일: 7번 조건 표시부터',
      '- 다음 문제(학생 입력): 8, 9',
      '- 숙제: p.32 1~5번',
    ].join('\n'));
    const text = JSON.stringify(d);
    for (const canary of ['BLOCKEDNOTE', 'STUDENTNOTE', 'OWNERNOTE', PHONE, '9876', '오래된']) expect(text).not.toContain(canary);
    expect(Object.keys(d.source).sort()).toEqual(['attendance_status', 'caution', 'checkout', 'first_focus', 'homework_status', 'intervention', 'plan_response', 'problem_refs']);
    expect(d.source.intervention).not.toHaveProperty('blocked_note');
    expect(d.source.intervention).not.toHaveProperty('redo_result');
    expect(d.source.checkout).not.toHaveProperty('redo_result');
    expect(d.rendered_body).not.toContain('재풀이');
    // Sources are read, never mutated or duplicated.
    const after = await all(`select count(*)::int n from public.session_interventions union all select count(*)::int from public.session_checkouts union all select count(*)::int from public.session_checkins`);
    expect(after).toEqual(before);
    const m = await message(d.message_id);
    expect(m).toMatchObject({ student_id: s.student, session_checkin_id: checkinId, message_type: 'daily_report', status: 'draft',
      idempotency_key: 'daily_report:' + checkinId, attendance_id: null, dry_run: false, daily_report_revision: 1 });
    expect((await one(`select phone from private.parent_message_recipients where message_id=$1`, [d.message_id])).phone).toBe(PHONE);
  }, 120_000);

  it('works without attendance, plan, intervention or checkout', async () => {
    await boot();
    const s = await seedClass(db, { name: '박둘' });
    await db.query(`update public.students set account_profile_id=$1 where id=$2`, [STUDENT_PROFILE, s.student]);
    const c = await checkin(STUDENT_PROFILE, { refs: null, homework: 'complete', focus: 'new_progress' });
    const d = await create(c.checkin_id);
    expect(d.rendered_body).toBe(['[시퀀스 수학] 박둘 학생 11월 18일 수업 리포트', '- 숙제(학생 체크): 완료', '- 오늘 먼저 할 것(학생 선택): 새 진도'].join('\n'));
    expect(d.source).toMatchObject({ attendance_status: null, plan_response: null, intervention: null, checkout: null });
  }, 120_000);

  it('is one report per checkin: retries and concurrent creates converge on one message and one recipient', async () => {
    await boot();
    const { checkinId } = await fullSource();
    const results = await Promise.all([create(checkinId), create(checkinId), create(checkinId)]);
    expect(new Set(results.map((r) => r.message_id)).size).toBe(1);
    expect(results.map((r) => r.result).sort()).toEqual(['created', 'existing', 'existing']);
    expect(await reportCount()).toBe(1);
    expect(await recipientCount()).toBe(1);
    const again = await create(checkinId);
    expect(again).toMatchObject({ result: 'existing', message_id: results[0].message_id, revision: 1 });
    await expect(db.query(`insert into public.parent_messages (student_id, message_type, template_code, template_version, rendered_body, status, idempotency_key, session_checkin_id, daily_report_revision)
      select student_id, 'daily_report', 'daily_report', 1, 'x', 'draft', 'other-key', session_checkin_id, 1 from public.parent_messages where id=$1`, [again.message_id]))
      .rejects.toThrow(/duplicate key|unique/);
  }, 120_000);

  it('keeps each checkin bound to its own student; never joins by name or phone', async () => {
    await boot();
    const a = await addStudent('같은이름', STUDENT_PROFILE);
    const b = await addStudent('같은이름', OTHER_PROFILE, { phone: '010-1111-2222' });
    const ca = await checkin(STUDENT_PROFILE);
    const cb = await checkin(OTHER_PROFILE, { refs: '99' });
    await intervene(cb.checkin_id, { progress: 'B만의 진행' });
    const ra = await create(ca.checkin_id);
    const rb = await create(cb.checkin_id);
    expect([ra.student_id, rb.student_id]).toEqual([a.student, b.student]);
    expect(ra.rendered_body).not.toContain('B만의 진행');
    expect(ra.rendered_body).not.toContain('99');
    expect([ra.recipient_phone_last4, rb.recipient_phone_last4]).toEqual(['5432', '2222']);
  }, 120_000);

  it('rejects unknown checkins and students without a primary guardian phone', async () => {
    await boot();
    await expect(create('00000000-0000-4000-8000-ffffffffffff')).rejects.toThrow(/check-in not found/);
    const s = await addStudent('무연락', STUDENT_PROFILE, { phone: '' });
    await db.query(`update public.guardians set name='보호자' where student_id=$1`, [s.student]);
    const c = await checkin(STUDENT_PROFILE);
    await expect(create(c.checkin_id)).rejects.toThrow(/primary guardian phone required/);
    expect(await reportCount()).toBe(0);
  }, 120_000);

  it('picks the latest intervention deterministically by (recorded_at desc, id desc) on a recorded_at tie', async () => {
    await boot();
    const HIGH = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
    const LOW = '00000000-0000-4000-8000-000000000001';
    const withId = async (id, checkinId, progress) => {
      await db.query(`alter table public.session_interventions alter column id set default '${id}'::uuid`);
      try { await intervene(checkinId, { progress }, '2099-11-18T07:40:00Z'); } finally {
        await db.query(`alter table public.session_interventions alter column id set default gen_random_uuid()`);
      }
    };
    await addStudent('동시각가', STUDENT_PROFILE);
    await addStudent('동시각나', OTHER_PROFILE, { phone: '010-1111-2222' });
    const ca = (await checkin(STUDENT_PROFILE)).checkin_id;
    const cb = (await checkin(OTHER_PROFILE)).checkin_id;
    // Highest id inserted first for A, last for B: insertion order must not matter.
    await withId(HIGH, ca, '높은 id 진행');
    await withId('00000000-0000-4000-8000-000000000002', ca, '낮은 id 진행');
    await withId(LOW, cb, '낮은 id 진행');
    await withId('ffffffff-ffff-4fff-bfff-fffffffffffe', cb, '높은 id 진행');
    const ties = await all(`select checkin_id, count(distinct recorded_at)::int t, count(*)::int n from public.session_interventions group by checkin_id`);
    expect(ties.map((r) => [r.t, r.n])).toEqual([[1, 2], [1, 2]]);
    for (const c of [ca, cb]) {
      const d = await create(c);
      expect(d.source.intervention.actual_progress).toBe('높은 id 진행');
      expect(d.rendered_body).toContain('- 오늘 진행: 높은 id 진행');
      expect(d.rendered_body).not.toContain('낮은 id 진행');
      // Stable on repeat reads (preview and source-change detection see the same row).
      expect((await preview(d.message_id)).source_changed).toBe(false);
    }
  }, 120_000);

  it('rejects a student with no primary guardian row cleanly, creating no message or recipient', async () => {
    await boot();
    const s = await addStudent('보호자행없음', STUDENT_PROFILE);
    await db.query(`delete from public.guardians where student_id=$1`, [s.student]);
    expect((await one(`select count(*)::int n from public.guardians where student_id=$1`, [s.student])).n).toBe(0);
    const c = await checkin(STUDENT_PROFILE);
    const messagesBefore = (await one(`select count(*)::int n from public.parent_messages`)).n;
    const recipientsBefore = (await one(`select count(*)::int n from private.parent_message_recipients`)).n;
    await expect(create(c.checkin_id)).rejects.toMatchObject({ code: '23514', message: expect.stringMatching(/primary guardian phone required/) });
    await expect(create(c.checkin_id)).rejects.toThrow(/primary guardian phone required/);
    expect(await reportCount()).toBe(0);
    expect(await recipientCount()).toBe(0);
    expect((await one(`select count(*)::int n from public.parent_messages`)).n).toBe(messagesBefore);
    expect((await one(`select count(*)::int n from private.parent_message_recipients`)).n).toBe(recipientsBefore);
    expect((await one(`select count(*)::int n from public.operations_audit where entity='daily_report'`)).n).toBe(0);
  }, 120_000);

  it('forces draft even when the template is already approved', async () => {
    await boot();
    await approveTemplate();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    expect(d).toMatchObject({ status: 'draft', template_approved: true });
    expect((await message(d.message_id)).queued_at).toBeNull();
  }, 120_000);
});

describe('daily report editing', () => {
  it('saves with an integer revision CAS; stale edits fail with 40001; hash follows body', async () => {
    await boot();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    const e1 = await update(d.message_id, 1, '  안녕하세요.\n오늘 잘 했습니다.  ');
    expect(e1).toMatchObject({ result: 'saved', revision: 2, rendered_body: '안녕하세요.\n오늘 잘 했습니다.', body_hash: sha('안녕하세요.\n오늘 잘 했습니다.') });
    await expect(update(d.message_id, 1, '다른 본문')).rejects.toMatchObject({ code: '40001' });
    // Ambiguous retry of the same committed edit converges truthfully.
    expect(await update(d.message_id, 1, '안녕하세요.\n오늘 잘 했습니다.')).toMatchObject({ result: 'unchanged', revision: 2 });
    const m = await message(d.message_id);
    expect(m).toMatchObject({ daily_report_revision: 2, daily_report_body_hash: sha('안녕하세요.\n오늘 잘 했습니다.') });
  }, 120_000);

  it('validates trimmed length and control characters', async () => {
    await boot();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    for (const bad of ['', '   ', 'x'.repeat(1001), 'a\u0007b', 'a\tb', 'a\u001bb', 'a\u007fb', null]) {
      await expect(update(d.message_id, 1, bad)).rejects.toMatchObject({ code: '22023' });
    }
    expect((await update(d.message_id, 1, 'x'.repeat(1000))).revision).toBe(2);
    expect((await update(d.message_id, 2, '줄1\r\n줄2')).rendered_body).toBe('줄1\n줄2');
  }, 120_000);

  it('cannot edit after approval or queueing, nor non-daily-report messages', async () => {
    await boot();
    await approveTemplate();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    await approve(d.message_id, 1, d.body_hash);
    await expect(update(d.message_id, 1, '바꾸기')).rejects.toMatchObject({ code: '40001' });
    await expect(regenerate(d.message_id, 1)).rejects.toMatchObject({ code: '40001' });
    await publish(d.message_id, 1, d.body_hash);
    await expect(update(d.message_id, 1, '바꾸기')).rejects.toMatchObject({ code: '40001' });
    // Even the table owner cannot rewrite a queued body or retarget the checkin.
    await expect(db.query(`update public.parent_messages set rendered_body='x', daily_report_revision=9 where id=$1`, [d.message_id])).rejects.toThrow(/immutable/);
    await expect(db.query(`update public.parent_messages set session_checkin_id=null where id=$1`, [d.message_id])).rejects.toThrow(/immutable/);
    const other = (await one(`select id from public.parent_messages where message_type <> 'daily_report' limit 1`));
    if (other) await expect(update(other.id, 1, 'x')).rejects.toThrow(/daily report not found/);
  }, 120_000);

  it('rejects a raw body change that does not advance the revision', async () => {
    await boot();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    await expect(db.query(`update public.parent_messages set rendered_body='우회' where id=$1`, [d.message_id])).rejects.toThrow(/revision/);
  }, 120_000);
});

describe('daily report source changes', () => {
  it('flags a changed source, blocks approval, and only regenerates on explicit request', async () => {
    await boot();
    await approveTemplate();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    const edited = await update(d.message_id, 1, '선생님이 다듬은 본문');
    await intervene(checkinId, { progress: '새 진행' }, '2099-11-18T07:50:00Z');
    const again = await create(checkinId);
    expect(again).toMatchObject({ result: 'existing', revision: 2, rendered_body: '선생님이 다듬은 본문', source_changed: true });
    await expect(approve(d.message_id, 2, edited.body_hash)).rejects.toThrow(/source changed/);
    await expect(regenerate(d.message_id, 1)).rejects.toMatchObject({ code: '40001' });
    const regen = await regenerate(d.message_id, 2);
    expect(regen).toMatchObject({ result: 'regenerated', revision: 3, source_changed: false });
    expect(regen.rendered_body).toContain('- 오늘 진행: 새 진행');
    expect((await approve(d.message_id, 3, regen.body_hash)).status).toBe('approved');
  }, 120_000);
});

describe('daily report preview', () => {
  it('returns exactly the stored body with narrow fields and no full phone; reads write no audit', async () => {
    await boot();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    const audits = (await one(`select count(*)::int n from public.operations_audit`)).n;
    const p = await preview(d.message_id);
    expect(Object.keys(p).sort()).toEqual(['body_hash', 'checkin_id', 'dry_run_expected', 'message_id', 'recipient_label', 'recipient_phone_last4',
      'recipient_ready', 'rendered_body', 'revision', 'source_changed', 'status', 'student_label', 'template_approved'].sort());
    expect(p).toMatchObject({ message_id: d.message_id, checkin_id: checkinId, rendered_body: d.rendered_body, revision: 1, body_hash: d.body_hash,
      status: 'draft', recipient_phone_last4: '5432', dry_run_expected: true });
    expect(JSON.stringify(p)).not.toContain('9876');
    await create(checkinId);
    await db.query(`select public.admin_daily_report_queue_status($1::date)`, [DAY]);
    expect((await one(`select count(*)::int n from public.operations_audit`)).n).toBe(audits);
    await expect(preview('00000000-0000-4000-8000-ffffffffffff')).rejects.toThrow(/daily report not found/);
  }, 120_000);
});

describe('daily report approval and publication', () => {
  it('approves only the exact revision/hash with an approved current template, then publishes once as dry-run', async () => {
    await boot();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    await expect(approve(d.message_id, 1, d.body_hash)).rejects.toThrow(/approved current template/);
    await approveTemplate();
    await expect(publish(d.message_id, 1, d.body_hash)).rejects.toMatchObject({ code: '40001' });
    await expect(approve(d.message_id, 2, d.body_hash)).rejects.toMatchObject({ code: '40001' });
    await expect(approve(d.message_id, 1, sha('other'))).rejects.toMatchObject({ code: '40001' });
    const a = await approve(d.message_id, 1, d.body_hash);
    expect(a).toMatchObject({ result: 'approved', status: 'approved', revision: 1, body_hash: d.body_hash });
    expect(await approve(d.message_id, 1, d.body_hash)).toMatchObject({ result: 'already_approved', status: 'approved' });
    expect((await message(d.message_id))).toMatchObject({ status: 'approved', approved_by: ADMIN, queued_at: null });
    await expect(publish(d.message_id, 1, sha('other'))).rejects.toMatchObject({ code: '40001' });
    const p = await publish(d.message_id, 1, d.body_hash);
    expect(p).toMatchObject({ result: 'published', status: 'queued', dry_run_expected: true });
    expect(await publish(d.message_id, 1, d.body_hash)).toMatchObject({ result: 'already_published', status: 'queued' });
    expect(await reportCount()).toBe(1);
    expect(await message(d.message_id)).toMatchObject({ status: 'queued', dry_run: true });
    expect(await recipientCount()).toBe(1);
  }, 120_000);

  it('the legacy approve path and draft queue never bypass the exact-revision flow', async () => {
    await boot();
    await approveTemplate();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    await expect(db.query(`select public.admin_approve_parent_message($1)`, [d.message_id])).rejects.toThrow(/state changed|daily report/);
    expect((await message(d.message_id)).status).toBe('draft');
    const m = await one(`select private.is_draft_parent_message(m) v from public.parent_messages m where id=$1`, [d.message_id]);
    expect(m.v).toBe(false);
  }, 120_000);

  it('the existing dry-run dispatcher claims the exact approved body and records a dry-run result', async () => {
    await boot();
    await approveTemplate();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    const e = await update(d.message_id, 1, '최종 리포트 본문');
    await approve(d.message_id, 2, e.body_hash);
    await publish(d.message_id, 2, e.body_hash);
    const claims = (await one(`select private.claim_parent_messages_at('dry_run', 10, $1::timestamptz) c`, ['2099-11-18T09:00:00Z'])).c;
    const mine = claims.filter((c) => c.message_id === d.message_id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ body: '최종 리포트 본문', recipient_phone: PHONE, idempotency_key: 'daily_report:' + checkinId, template_code: 'daily_report' });
    expect(sha(mine[0].body)).toBe(e.body_hash);
    const status = (await one(`select private.record_delivery_result_at($1, $2, $3, 'sent', 'dry_run', $4, true, $5::timestamptz) s`,
      [d.message_id, mine[0].attempt_no, mine[0].claim_nonce, 'dry-run:daily_report:' + checkinId, '2099-11-18T09:00:01Z'])).s;
    expect(status).toBe('sent');
    expect(await message(d.message_id)).toMatchObject({ status: 'sent', dry_run: true });
    expect((await one(`select provider from public.message_delivery_attempts where message_id=$1`, [d.message_id])).provider).toBe('dry_run');
    expect(await publish(d.message_id, 2, e.body_hash)).toMatchObject({ result: 'already_published', status: 'sent' });
    const q = (await one(`select public.admin_daily_report_queue_status($1::date) v`, [DAY])).v;
    expect(q).toEqual([{ checkin_id: checkinId, message_id: d.message_id, status: 'sent', revision: 2, dry_run: true }]);
  }, 120_000);

  it('denies invalid transitions: cancelled reports cannot be approved, published, or edited', async () => {
    await boot();
    await approveTemplate();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    await db.query(`select public.admin_cancel_parent_message($1, 'draft')`, [d.message_id]);
    await expect(approve(d.message_id, 1, d.body_hash)).rejects.toMatchObject({ code: '40001' });
    await expect(publish(d.message_id, 1, d.body_hash)).rejects.toMatchObject({ code: '40001' });
    await expect(update(d.message_id, 1, 'x')).rejects.toMatchObject({ code: '40001' });
    expect(await create(checkinId)).toMatchObject({ result: 'existing', status: 'cancelled' });
    expect(await reportCount()).toBe(1);
  }, 120_000);
});

describe('daily report audit', () => {
  it('records admin-attributed state/revision evidence without body or phone', async () => {
    await boot();
    await approveTemplate();
    const { checkinId } = await fullSource();
    const d = await create(checkinId);
    const e = await update(d.message_id, 1, '감사 확인용 본문 BODYCANARY');
    await approve(d.message_id, 2, e.body_hash);
    await publish(d.message_id, 2, e.body_hash);
    const events = await all(`select action, actor_id, actor_kind, after_data from public.operations_audit where entity='daily_report' and entity_id=$1 order by id`, [d.message_id]);
    expect(events.map((x) => [x.action, x.actor_id, x.actor_kind, x.after_data.event, x.after_data.status, x.after_data.revision])).toEqual([
      ['INSERT', ADMIN, 'admin', 'created', 'draft', 1],
      ['UPDATE', ADMIN, 'admin', 'edited', 'draft', 2],
      ['UPDATE', ADMIN, 'admin', 'approved', 'approved', 2],
      ['UPDATE', ADMIN, 'admin', 'published', 'queued', 2],
    ]);
    expect(events[1].after_data).toMatchObject({ checkin_id: checkinId, body_hash: e.body_hash, body_changed: true, from_status: 'draft' });
    const everything = JSON.stringify(await all(`select before_data, after_data from public.operations_audit where entity_id=$1`, [d.message_id]));
    for (const canary of ['BODYCANARY', PHONE, '보호자', '김하나', 'rendered_body', 'recipient']) expect(everything).not.toContain(canary);
  }, 120_000);
});

describe('existing parent messages after the daily report migration', () => {
  const TYPES = ['present', 'late', 'missing', 'absent', 'checkout', 'makeup_offer'];
  const STATUSES = ['draft', 'approved', 'queued', 'sent', 'delivered', 'failed', 'cancelled'];
  const draftMatrix = async (types) => {
    const out = {};
    for (const type of types) for (const status of STATUSES) {
      out[`${type}/${status}`] = (await one(`select private.is_draft_parent_message(jsonb_populate_record(null::public.parent_messages, $1::jsonb)) v`,
        [JSON.stringify({ message_type: type, status })])).v;
    }
    return out;
  };

  it('private.is_draft_parent_message is unchanged for every existing type/status and excludes only daily_report', async () => {
    db = await createOpsDb(OPS_MIGRATIONS.filter((m) => ![MIGRATION, '20261209010000_pause_redo_reporting.sql'].includes(m)));
    const before = await draftMatrix(TYPES);
    await db.close();
    db = null;
    await boot();
    expect(await draftMatrix(TYPES)).toEqual(before);
    for (const [key, v] of Object.entries(before)) {
      const [type, status] = key.split('/');
      expect([key, v]).toEqual([key, ['draft', 'approved'].includes(status) && type !== 'makeup_offer']);
    }
    expect(Object.values(await draftMatrix(['daily_report']))).toEqual(STATUSES.map(() => false));
  }, 180_000);

  it('ordinary attendance drafts still list in the ops draft queue, approve to queued, claim, and cancel exactly as before; daily_report stays out', async () => {
    await boot();
    const s = await addStudent('출결알림', STUDENT_PROFILE);
    const other = await addStudent('취소대상', OTHER_PROFILE, { phone: '010-1111-2222' });
    await db.query(`update public.attendance_records set status='absent' where id=$1`, [s.attendance]);
    await db.query(`update public.attendance_records set status='absent' where id=$1`, [other.attendance]);
    const absent = await one(`select id, status, message_type from public.parent_messages where attendance_id=$1`, [s.attendance]);
    const toCancel = await one(`select id, status from public.parent_messages where attendance_id=$1`, [other.attendance]);
    expect(absent).toMatchObject({ status: 'draft', message_type: 'absent' });
    expect(toCancel.status).toBe('draft');
    // A daily report draft exists alongside but never appears in the generic draft queue.
    const c = await checkin(STUDENT_PROFILE);
    const report = await create(c.checkin_id);

    const page = (await one(`select public.admin_operations_queue_page('draft_messages', null) v`)).v;
    const pageIds = JSON.stringify(page);
    expect(pageIds).toContain(absent.id);
    expect(pageIds).toContain(toCancel.id);
    expect(pageIds).not.toContain(report.message_id);
    const snap = (await one(`select private.admin_operations_snapshot_for($1::date) v`, [DAY])).v;
    expect(snap.queues.draft_messages.total).toBe(2);
    expect(JSON.stringify(snap.draft_messages)).not.toContain(report.message_id);

    // Unapproved template: the replacement approve still refuses with the original error.
    await expect(db.query(`select public.admin_approve_parent_message($1)`, [absent.id])).rejects.toThrow(/approved current template and recipient snapshot required/);
    await db.query(`select public.admin_approve_message_template('attendance_absent')`);
    await db.query(`select public.admin_approve_parent_message($1)`, [absent.id]);
    expect(await message(absent.id)).toMatchObject({ status: 'queued', approved_by: ADMIN, dry_run: false });
    expect((await message(absent.id)).queued_at).not.toBeNull();
    await expect(db.query(`select public.admin_approve_parent_message($1)`, [absent.id])).rejects.toMatchObject({ code: '40001' });

    // Cancellation of an ordinary draft is unchanged.
    await db.query(`select public.admin_cancel_parent_message($1, 'draft')`, [toCancel.id]);
    expect((await message(toCancel.id)).status).toBe('cancelled');
    const after = (await one(`select public.admin_operations_queue_page('draft_messages', null) v`)).v;
    expect(JSON.stringify(after)).not.toContain(toCancel.id);
    expect(JSON.stringify(after)).not.toContain(absent.id);

    // The dry-run dispatcher still claims the ordinary queued message (and not the unpublished report).
    const claims = (await one(`select private.claim_parent_messages_at('dry_run', 10, $1::timestamptz) c`, ['2099-11-18T09:00:00Z'])).c;
    expect(claims.map((x) => x.message_id)).toEqual([absent.id]);
    expect(claims[0]).toMatchObject({ recipient_phone: PHONE, template_code: 'attendance_absent' });
    const status = (await one(`select private.record_delivery_result_at($1, $2, $3, 'sent', 'dry_run', $4, true, $5::timestamptz) s`,
      [absent.id, claims[0].attempt_no, claims[0].claim_nonce, 'dry-run:absent', '2099-11-18T09:00:01Z'])).s;
    expect(status).toBe('sent');
    expect((await message(report.message_id)).status).toBe('draft');
  }, 120_000);
});

describe('student 360 stays read-only for daily reports', () => {
  it('lists the daily report in the messages history without body, recipient or controls data', async () => {
    await boot();
    const { s, checkinId } = await fullSource();
    const d = await create(checkinId);
    await update(d.message_id, 1, '360 BODYCANARY');
    const page = (await one(`select public.admin_student_360_history($1, 'messages', null, null, 20) v`, [s.student])).v;
    const mine = page.items.filter((i) => i.id === d.message_id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ message_type: 'daily_report', status: 'draft' });
    const text = JSON.stringify(page);
    for (const canary of ['BODYCANARY', PHONE, 'rendered_body', 'recipient']) expect(text).not.toContain(canary);
  }, 120_000);
});
