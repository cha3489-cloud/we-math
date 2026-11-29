import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createOpsDb, seedClass, asActor, OPS_MIGRATIONS, STUDENT_PROFILE, OTHER_PROFILE } from './helpers/ops-db.js';

// Plan-completion growth points ("Clear Progress" first slice). Points come only from
// teacher-confirmed plan items; students read a self-only summary RPC, never the ledger.
const GROWTH = '20261128000000_student_growth_points.sql';
const sqlText = readFileSync(resolve(import.meta.dirname, '../supabase/migrations', GROWTH), 'utf8');

let db;
afterEach(async () => { if (db) await db.close(); db = null; });

const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;

async function setup(options) {
  expect(OPS_MIGRATIONS.at(-1)).toBe(GROWTH);
  db = await createOpsDb(OPS_MIGRATIONS, options);
  const me = await seedClass(db, { name: '가나다' });
  const other = await seedClass(db, { name: '라마바' });
  await db.query(`update public.students set account_profile_id=$1 where id=$2`, [STUDENT_PROFILE, me.student]);
  await db.query(`update public.students set account_profile_id=$1 where id=$2`, [OTHER_PROFILE, other.student]);
  const today = (await one(`select (now() at time zone 'Asia/Seoul')::date::text as d`)).d;
  return { me: me.student, other: other.student, today };
}

const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Publishes a plan for any date and returns its items (sorted) so tests can drive them.
async function publishPlan(student, date, items) {
  await asActor(db);
  const plan = (await one(`select public.admin_save_learning_plan_draft($1, $2::date, null, $3::jsonb) as id`, [student, date, JSON.stringify(items)])).id;
  const rev = (await one(`select source_revision from public.daily_learning_plans where id=$1`, [plan])).source_revision;
  await db.query(`select public.admin_publish_learning_plan($1, $2)`, [plan, rev]);
  const rows = await all(`select id, item_type from public.daily_learning_plan_items where plan_id=$1 order by sort_order`, [plan]);
  return { plan, items: rows };
}
// Student completion for past dates is seeded as the owner (the student RPC only accepts today).
const submit = (itemId) => db.query(`update public.daily_learning_plan_items set student_status='submitted', submitted_at=now() where id=$1`, [itemId]);
const confirm = async (itemId) => { await asActor(db); await db.query(`select public.admin_confirm_learning_item($1)`, [itemId]); };
async function completeAll(plan) {
  for (const item of plan.items.filter((i) => i.item_type !== 'note')) { await submit(item.id); await confirm(item.id); }
}
const ledger = () => all(`select student_id, rule_code, points, evidence_type, evidence_id, idempotency_key, earned_on::text as earned_on from public.growth_point_ledger order by created_at, idempotency_key`);
const summaryAs = async (uid) => {
  await asActor(db, { uid, admin: false });
  try { return (await one(`select public.student_growth_summary() as v`)).v; } finally { await asActor(db); }
};
const weekly = async (now) => (await one(`select private.process_weekly_growth($1::timestamptz) as r`, [now])).r;

const HOMEWORK = { item_type: 'homework', title: '숙제 p.30' };
const REDO = { item_type: 'redo', title: '오답 3번 재풀이' };
const NOTE = { item_type: 'note', title: '오늘은 개념 복습' };

describe('growth point ledger DDL and access boundary', () => {
  it('creates an append-only ledger with the required columns, unique idempotency key and student FK', async () => {
    await setup();
    const cols = (await all(`select column_name from information_schema.columns where table_schema='public' and table_name='growth_point_ledger' order by ordinal_position`)).map((r) => r.column_name);
    expect(cols).toEqual(expect.arrayContaining(['id', 'student_id', 'rule_code', 'points', 'evidence_type', 'evidence_id', 'idempotency_key', 'earned_on', 'created_at']));
    const defs = (await all(`select pg_get_constraintdef(oid) as d from pg_constraint where conrelid='public.growth_point_ledger'::regclass`)).map((r) => r.d);
    expect(defs.some((d) => /UNIQUE \(idempotency_key\)/.test(d))).toBe(true);
    expect(defs.some((d) => /FOREIGN KEY \(student_id\) REFERENCES students\(id\)/.test(d))).toBe(true);
    expect((await one(`select relrowsecurity from pg_class where oid='public.growth_point_ledger'::regclass`)).relrowsecurity).toBe(true);
    const s = (await one(`select id from public.students limit 1`)).id;
    await expect(db.query(`insert into public.growth_point_ledger (student_id, rule_code, points, evidence_type, evidence_id, idempotency_key, earned_on) values ($1, 'daily_plan_complete', 999, 'plan', 'x', 'k1', current_date)`, [s])).rejects.toThrow();
    await expect(db.query(`insert into public.growth_point_ledger (student_id, rule_code, points, evidence_type, evidence_id, idempotency_key, earned_on) values ($1, 'praise', 5, 'plan', 'x', 'k1', current_date)`, [s])).rejects.toThrow();
    await db.query(`insert into public.growth_point_ledger (student_id, rule_code, points, evidence_type, evidence_id, idempotency_key, earned_on) values ($1, 'redo_success', 10, 'plan_item', 'x', 'k1', current_date)`, [s]);
    await expect(db.query(`update public.growth_point_ledger set points = 10`)).rejects.toThrow(/append-only/);
    await expect(db.query(`delete from public.growth_point_ledger`)).rejects.toThrow(/append-only/);
  }, 60_000);

  it('grants browser roles nothing on the ledger and only the documented RPC boundary, even with Supabase default privileges', async () => {
    await setup({ supabaseDefaultPrivileges: true });
    const t = await one(`select
      has_table_privilege('anon', 'public.growth_point_ledger', 'select,insert,update,delete,truncate,references,trigger') as anon,
      has_table_privilege('authenticated', 'public.growth_point_ledger', 'select,insert,update,delete,truncate,references,trigger') as auth`);
    expect(t).toEqual({ anon: false, auth: false });
    const fn = async (sig) => one(`select has_function_privilege('anon', $1::regprocedure, 'execute') as anon,
      has_function_privilege('authenticated', $1::regprocedure, 'execute') as auth,
      has_function_privilege('service_role', $1::regprocedure, 'execute') as svc`, [sig]);
    expect(await fn('public.student_growth_summary()')).toEqual({ anon: false, auth: true, svc: false });
    expect(await fn('public.service_growth_weekly_tick()')).toEqual({ anon: false, auth: false, svc: true });
    const growthFns = await all(`
      select p.oid::regprocedure::text as sig, p.prosecdef as definer, coalesce(array_to_string(p.proconfig, ','), '') as cfg,
        has_function_privilege('public', p.oid, 'execute') as pub
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public','private') and (p.proname like '%growth%')`);
    expect(growthFns.length).toBeGreaterThanOrEqual(5);
    for (const f of growthFns) {
      expect([f.sig, f.pub]).toEqual([f.sig, false]);
      if (f.definer) expect([f.sig, f.cfg]).toEqual([f.sig, 'search_path=""']);
    }
    const privateGrowthFns = await all(`
      select p.oid::regprocedure::text as sig,
        has_function_privilege('anon', p.oid, 'execute') as anon,
        has_function_privilege('authenticated', p.oid, 'execute') as auth,
        has_function_privilege('service_role', p.oid, 'execute') as svc
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'private' and p.proname like '%growth%'`);
    expect(privateGrowthFns.length).toBeGreaterThanOrEqual(5);
    for (const f of privateGrowthFns) {
      expect([f.sig, f.anon, f.auth, f.svc]).toEqual([f.sig, false, false, false]);
    }
    expect((await one(`select provolatile from pg_proc where oid='public.student_growth_summary()'::regprocedure`)).provolatile).toBe('s');
  }, 60_000);

  it('denies direct ledger reads/writes and processor calls to browser roles', async () => {
    const s = await setup();
    await asActor(db, { uid: STUDENT_PROFILE, admin: false });
    await db.exec(`set role authenticated`);
    try {
      await expect(db.query(`select * from public.growth_point_ledger`)).rejects.toThrow(/permission denied/);
      await expect(db.query(`insert into public.growth_point_ledger (student_id, rule_code, points, evidence_type, evidence_id, idempotency_key, earned_on) values ($1, 'redo_success', 10, 'x', 'x', 'x', current_date)`, [s.me])).rejects.toThrow(/permission denied/);
      await expect(db.query(`select public.service_growth_weekly_tick()`)).rejects.toThrow(/permission denied/);
      await expect(db.query(`select private.process_weekly_growth(now())`)).rejects.toThrow(/permission denied/);
    } finally { await db.exec(`reset role`); }
    await db.exec(`set role anon`);
    try {
      await expect(db.query(`select public.student_growth_summary()`)).rejects.toThrow(/permission denied/);
    } finally { await db.exec(`reset role`); }
    await asActor(db);
  }, 60_000);

  it('runs without pg_cron and schedules a uniquely named daily job through the guarded pattern', () => {
    expect(sqlText).toMatch(/pg_available_extensions where name = 'pg_cron'/);
    expect(sqlText).toContain("jobname = ''sequence-growth-weekly-tick''");
    expect(sqlText).toMatch(/cron[.]schedule[(]''sequence-growth-weekly-tick'', ''[0-9]+ [0-9]+ [*] [*] [*]'', ''select public[.]service_growth_weekly_tick[(][)]''[)]/);
    expect(sqlText).not.toMatch(/notion/i);
  });
});

describe('daily and redo points on teacher confirmation', () => {
  it('awards nothing for student submission alone', async () => {
    const s = await setup();
    const p = await publishPlan(s.me, s.today, [HOMEWORK, REDO]);
    for (const i of p.items) await submit(i.id);
    expect(await ledger()).toEqual([]);
  }, 60_000);

  it('awards redo +10 per confirmed redo item and daily +20 once all non-note items are confirmed', async () => {
    const s = await setup();
    const p = await publishPlan(s.me, s.today, [HOMEWORK, REDO, NOTE]);
    const [homework, redo] = p.items;
    await submit(redo.id); await confirm(redo.id);
    expect((await ledger()).map((r) => [r.rule_code, r.points, r.idempotency_key])).toEqual([['redo_success', 10, 'redo:plan-item:' + redo.id]]);
    await submit(homework.id);
    expect((await ledger()).length).toBe(1);
    await confirm(homework.id);
    const rows = await ledger();
    expect(rows.map((r) => [r.rule_code, r.points, r.idempotency_key])).toEqual([
      ['redo_success', 10, 'redo:plan-item:' + redo.id],
      ['daily_plan_complete', 20, 'daily-plan:' + p.plan],
    ]);
    expect(rows.every((r) => r.student_id === s.me)).toBe(true);
    expect(rows[1]).toMatchObject({ evidence_type: 'daily_learning_plan', evidence_id: p.plan });
    // A repeated confirm is rejected by the existing CAS and never duplicates points.
    await expect(confirm(homework.id)).rejects.toThrow(/state changed/);
    // Concurrent/retried evaluation is idempotent through the unique key.
    await db.query(`select private.award_plan_growth($1)`, [p.plan]);
    await db.query(`select private.award_plan_growth($1)`, [p.plan]);
    expect((await ledger()).length).toBe(2);
  }, 60_000);

  it('never awards daily points for a plan whose only items are notes', async () => {
    const s = await setup();
    const p = await publishPlan(s.me, s.today, [NOTE]);
    await db.query(`select private.award_plan_growth($1)`, [p.plan]);
    expect(await ledger()).toEqual([]);
  }, 60_000);

  it('awards the daily bonus once per plan date even if a new revision is republished and completed', async () => {
    const s = await setup();
    const first = await publishPlan(s.me, s.today, [HOMEWORK]);
    await completeAll(first);
    const second = await publishPlan(s.me, s.today, [{ item_type: 'homework', title: '수정 숙제' }]);
    await completeAll(second);
    expect((await ledger()).filter((r) => r.rule_code === 'daily_plan_complete').map((r) => r.evidence_id)).toEqual([first.plan]);
  }, 60_000);

  it('awards a feedback-sourced redo only once across republished plans and later dates', async () => {
    const s = await setup();
    const sourceRedo = { ...REDO, source_id: 'feedback_item:00000000-0000-0000-0000-00000000feed' };
    const first = await publishPlan(s.me, s.today, [sourceRedo]);
    await completeAll(first);
    const revised = await publishPlan(s.me, s.today, [sourceRedo]);
    await completeAll(revised);
    const tomorrow = await publishPlan(s.me, addDays(s.today, 1), [sourceRedo]);
    await completeAll(tomorrow);
    const redoRows = (await ledger()).filter((r) => r.rule_code === 'redo_success');
    expect(redoRows).toHaveLength(1);
    expect(redoRows[0].idempotency_key).toBe(`redo-source:${s.me}:${sourceRedo.source_id}`);
  }, 60_000);
});

describe('weekly plan completion tick', () => {
  // ISO week Mon 2026-11-02 .. Sun 2026-11-08 (Asia/Seoul).
  const MON = '2026-11-02';
  const WED = '2026-11-04';

  it('awards +50 once for a closed week where every planned day is teacher-complete', async () => {
    const s = await setup();
    await completeAll(await publishPlan(s.me, MON, [HOMEWORK]));
    await completeAll(await publishPlan(s.me, WED, [HOMEWORK, NOTE]));
    await publishPlan(s.me, '2026-11-05', [NOTE]); // a note-only day is not a planned day
    expect(await weekly('2026-11-08T23:59:00+09:00')).toMatchObject({ awarded: 0 }); // week still open
    expect(await weekly('2026-11-09T00:00:00+09:00')).toMatchObject({ awarded: 1 });
    expect(await weekly('2026-11-09T06:00:00+09:00')).toMatchObject({ awarded: 0 });
    const rows = (await ledger()).filter((r) => r.rule_code === 'weekly_plan_complete');
    expect(rows).toEqual([expect.objectContaining({ student_id: s.me, points: 50, idempotency_key: `weekly-plan:${s.me}:${MON}`, evidence_type: 'plan_week', evidence_id: MON })]);
  }, 60_000);

  it('does not award a week with any incomplete planned day, or with zero planned days', async () => {
    const s = await setup();
    await completeAll(await publishPlan(s.me, MON, [HOMEWORK]));
    const wed = await publishPlan(s.me, WED, [HOMEWORK, REDO]);
    await submit(wed.items[0].id); await confirm(wed.items[0].id);
    await submit(wed.items[1].id); // submitted only, never confirmed
    await publishPlan(s.other, MON, [NOTE]);
    expect(await weekly('2026-11-10T09:00:00+09:00')).toMatchObject({ awarded: 0 });
    expect((await ledger()).filter((r) => r.rule_code === 'weekly_plan_complete')).toEqual([]);
  }, 60_000);

  it('recalculates a closed week for 14 days after its Sunday and never after', async () => {
    const s = await setup();
    const wed = await publishPlan(s.me, WED, [HOMEWORK]);
    await submit(wed.items[0].id);
    expect(await weekly('2026-11-09T09:00:00+09:00')).toMatchObject({ awarded: 0 });
    await confirm(wed.items[0].id); // late teacher confirmation
    expect(await weekly('2026-11-23T00:00:00+09:00')).toMatchObject({ awarded: 0 }); // Sunday + 15
    expect(await weekly('2026-11-22T23:59:00+09:00')).toMatchObject({ awarded: 1 }); // Sunday + 14
  }, 60_000);

  it('rechecks the just-confirmed student immediately for a recently closed week', async () => {
    const s = await setup();
    const dow = new Date(s.today + 'T00:00:00Z').getUTCDay() || 7;
    const currentMonday = addDays(s.today, 1 - dow);
    const previousMonday = addDays(currentMonday, -7);
    await completeAll(await publishPlan(s.me, previousMonday, [HOMEWORK]));
    const rows = (await ledger()).filter((r) => r.rule_code === 'weekly_plan_complete');
    expect(rows).toEqual([expect.objectContaining({ student_id: s.me, evidence_id: previousMonday })]);
  }, 60_000);

  it('enforces the closed-week and 14-day boundaries in the per-student processor', async () => {
    const s = await setup();
    await completeAll(await publishPlan(s.me, MON, [HOMEWORK]));
    expect((await one(`select private.process_growth_student_week($1, $2::date, $3::date) as n`, [s.me, MON, '2026-11-08'])).n).toBe(0);
    expect((await one(`select private.process_growth_student_week($1, $2::date, $3::date) as n`, [s.me, MON, '2026-11-22'])).n).toBe(1);
    expect((await one(`select private.process_growth_student_week($1, $2::date, $3::date) as n`, [s.me, MON, '2026-11-23'])).n).toBe(0);
  }, 60_000);

  it('exposes a service-only wrapper that processes the current time', async () => {
    await setup();
    expect(await one(`select public.service_growth_weekly_tick() as r`)).toEqual({ r: expect.objectContaining({ awarded: 0 }) });
  }, 60_000);
});

describe('student_growth_summary', () => {
  it('reports unlinked for accounts without an active linked student', async () => {
    const s = await setup();
    await db.query(`update public.students set account_profile_id=null where id=$1`, [s.other]);
    expect(await summaryAs(OTHER_PROFILE)).toEqual({ status: 'unlinked' });
    await db.query(`update public.profiles set must_change_pin=true where id=$1`, [STUDENT_PROFILE]);
    expect(await summaryAs(STUDENT_PROFILE)).toEqual({ status: 'unlinked' });
    await db.query(`update public.profiles set must_change_pin=false, suspended_at=now() where id=$1`, [STUDENT_PROFILE]);
    expect(await summaryAs(STUDENT_PROFILE)).toEqual({ status: 'unlinked' });
    await db.query(`update public.profiles set suspended_at=null where id=$1`, [STUDENT_PROFILE]);
    await db.query(`update public.students set status='withdrawn' where id=$1`, [s.me]);
    expect(await summaryAs(STUDENT_PROFILE)).toEqual({ status: 'unlinked' });
    await asActor(db, { uid: '', admin: false });
    await expect(db.query(`select public.student_growth_summary()`)).rejects.toThrow(/login required/);
    await asActor(db);
  }, 60_000);

  it('returns today counts that separate submitted from teacher-confirmed, and the current KST week', async () => {
    const s = await setup();
    const p = await publishPlan(s.me, s.today, [HOMEWORK, REDO, { item_type: 'carryover', title: '이어하기' }, NOTE]);
    await submit(p.items[0].id); await confirm(p.items[0].id);
    await submit(p.items[1].id);
    const v = await summaryAs(STUDENT_PROFILE);
    expect(v.status).toBe('ready');
    expect(v.today).toBe(s.today);
    const dow = new Date(s.today + 'T00:00:00Z').getUTCDay() || 7;
    expect(v.week_start).toBe(addDays(s.today, 1 - dow));
    expect(v.week_end).toBe(addDays(s.today, 7 - dow));
    expect(v.today_plan).toEqual({ has_plan: true, total: 3, confirmed: 1, submitted: 1 });
    expect(v.planned_days).toBe(1);
    expect(v.completed_days).toBe(0);
    expect(v.total_points).toBe(0);
    expect(v.points_by_rule).toEqual({ daily_plan_complete: 0, redo_success: 0, weekly_plan_complete: 0 });
  }, 60_000);

  it('reports no today plan honestly', async () => {
    await setup();
    const v = await summaryAs(STUDENT_PROFILE);
    expect(v.today_plan).toEqual({ has_plan: false, total: 0, confirmed: 0, submitted: 0 });
    expect(v).toMatchObject({ planned_days: 0, completed_days: 0, total_points: 0, avatar_level: 1, next_level_points: 120, recent: [] });
    expect(v.growth_stage).toMatchObject({ current: 'none', completed_days_total: 0 });
  }, 60_000);

  it('computes totals, avatar level thresholds and self-only recent entries without other students', async () => {
    const s = await setup();
    const insert = (student, rule, points, key) => db.query(`insert into public.growth_point_ledger (student_id, rule_code, points, evidence_type, evidence_id, idempotency_key, earned_on) values ($1, $2, $3, 'seed', 'seed', $4, (now() at time zone 'Asia/Seoul')::date)`, [student, rule, points, key]);
    for (let i = 0; i < 6; i += 1) await insert(s.me, 'daily_plan_complete', 20, 'd' + i);
    await insert(s.me, 'redo_success', 10, 'r1');
    for (let i = 0; i < 40; i += 1) await insert(s.other, 'weekly_plan_complete', 50, 'o' + i);
    let v = await summaryAs(STUDENT_PROFILE);
    expect(v.total_points).toBe(130);
    expect(v.points_by_rule).toEqual({ daily_plan_complete: 120, redo_success: 10, weekly_plan_complete: 0 });
    expect(v).toMatchObject({ avatar_level: 2, level_floor: 120, next_level_at: 300, next_level_points: 170 });
    expect(v.recent.length).toBe(7);
    expect(Object.keys(v.recent[0]).sort()).toEqual(['created_at', 'earned_on', 'points', 'rule_code']);
    const json = JSON.stringify(v);
    expect(json).not.toContain(s.other);
    expect(json).not.toContain(s.me);
    expect(json).not.toContain('idempotency');
    v = await summaryAs(OTHER_PROFILE);
    expect(v).toMatchObject({ total_points: 2000, avatar_level: 7, level_floor: 1750, next_level_at: 2400, next_level_points: 400 });
    expect(v.recent.length).toBe(10);
    await insert(s.other, 'weekly_plan_complete', 50, 'o-last');
    for (let i = 0; i < 8; i += 1) await insert(s.other, 'weekly_plan_complete', 50, 'o-more' + i);
    v = await summaryAs(OTHER_PROFILE);
    expect(v).toMatchObject({ total_points: 2450, avatar_level: 8, next_level_at: null, next_level_points: null });
  }, 60_000);

  it('separates the growth stage from points: start after one confirmed-complete day, steady at >=2 recent planned days and >=70%', async () => {
    const s = await setup();
    await completeAll(await publishPlan(s.me, addDays(s.today, -3), [HOMEWORK]));
    let v = await summaryAs(STUDENT_PROFILE);
    expect(v.growth_stage).toMatchObject({ current: 'start', completed_days_total: 1, recent_planned_days: 1, recent_completed_days: 1 });
    // An incomplete plan for today is still in progress and does not lower the rate.
    await publishPlan(s.me, s.today, [HOMEWORK]);
    await completeAll(await publishPlan(s.me, addDays(s.today, -2), [REDO]));
    v = await summaryAs(STUDENT_PROFILE);
    expect(v.growth_stage).toMatchObject({ current: 'steady', recent_planned_days: 2, recent_completed_days: 2 });
    // 2 of 3 past planned days (67%) falls below the steady threshold.
    await publishPlan(s.me, addDays(s.today, -1), [HOMEWORK]);
    v = await summaryAs(STUDENT_PROFILE);
    expect(v.growth_stage).toMatchObject({ current: 'start', recent_planned_days: 3, recent_completed_days: 2 });
    // Plans older than four weeks are not "recent".
    await completeAll(await publishPlan(s.me, addDays(s.today, -40), [HOMEWORK]));
    v = await summaryAs(STUDENT_PROFILE);
    expect(v.growth_stage).toMatchObject({ completed_days_total: 3, recent_planned_days: 3 });
  }, 60_000);

  it('does not count another student\'s plans in my summary', async () => {
    const s = await setup();
    await completeAll(await publishPlan(s.other, s.today, [HOMEWORK]));
    const v = await summaryAs(STUDENT_PROFILE);
    expect(v).toMatchObject({ planned_days: 0, completed_days: 0, total_points: 0 });
    expect(v.today_plan.has_plan).toBe(false);
    expect((await summaryAs(OTHER_PROFILE))).toMatchObject({ planned_days: 1, completed_days: 1, total_points: 20 });
  }, 60_000);
});
