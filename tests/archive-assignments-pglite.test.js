import { afterEach, describe, expect, it } from 'vitest';
import { createOpsDb, asActor, OPS_MIGRATIONS, ADMIN, STUDENT_PROFILE } from './helpers/ops-db.js';

let db;
afterEach(async () => { if (db) await db.close(); db = null; });
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const days = (n) => `now() - interval '${n} days'`;

async function boot() {
  db = await createOpsDb(OPS_MIGRATIONS, { supabaseDefaultPrivileges: true });
  await asActor(db);
}
const assignment = async (title, dueSql) => (await one(
  `insert into public.assignments (student_id, created_by, title, due_at) values ($1,$2,$3,${dueSql}) returning id`,
  [STUDENT_PROFILE, ADMIN, title])).id;
const archivedIds = async () => (await db.query(`select title from public.assignments where archived_at is not null order by title`)).rows.map((r) => r.title);

describe('archiving old assignments', () => {
  it('archives and restores chosen assignments, keeping submissions', async () => {
    await boot();
    const a = await assignment('옛 과제', days(90));
    await db.query(`insert into public.submissions (assignment_id, student_id, attempt_no, body) values ($1,$2,1,'풀이')`, [a, STUDENT_PROFILE]);
    expect((await one(`select public.admin_set_assignments_archived($1::uuid[], true) n`, [[a]])).n).toBe(1);
    expect(await archivedIds()).toEqual(['옛 과제']);
    expect((await one(`select count(*)::int n from public.submissions`)).n).toBe(1);
    // already archived -> nothing changes; restore works
    expect((await one(`select public.admin_set_assignments_archived($1::uuid[], true) n`, [[a]])).n).toBe(0);
    expect((await one(`select public.admin_set_assignments_archived($1::uuid[], false) n`, [[a]])).n).toBe(1);
    expect(await archivedIds()).toEqual([]);
    expect((await one(`select archived_by from public.assignments where id=$1`, [a])).archived_by).toBeNull();
  }, 60_000);

  it('bulk-archives only never-submitted assignments due before the chosen day', async () => {
    await boot();
    await assignment('오래된 미제출', days(60));
    await assignment('최근 미제출', days(2));
    await assignment('기한 없음', 'null');
    const submitted = await assignment('오래된 제출함', days(60));
    await db.query(`insert into public.submissions (assignment_id, student_id, attempt_no, body) values ($1,$2,1,'풀이')`, [submitted, STUDENT_PROFILE]);
    const cutoff = (await one(`select (private.kst_today() - 14)::text d`)).d;
    expect((await one(`select public.admin_archive_unsubmitted_before($1::date) n`, [cutoff])).n).toBe(1);
    expect(await archivedIds()).toEqual(['오래된 미제출']);
    await expect(db.query(`select public.admin_archive_unsubmitted_before((private.kst_today() + 1))`)).rejects.toThrow(/invalid date/);
  }, 60_000);

  it('is admin-only and bounded', async () => {
    await boot();
    const a = await assignment('과제', days(30));
    await asActor(db, { uid: STUDENT_PROFILE, admin: false });
    await expect(db.query(`select public.admin_set_assignments_archived($1::uuid[], true)`, [[a]])).rejects.toThrow(/admin required/);
    await expect(db.query(`select public.admin_archive_unsubmitted_before(private.kst_today())`)).rejects.toThrow(/admin required/);
    await asActor(db);
    await expect(db.query(`select public.admin_set_assignments_archived($1::uuid[], true)`, [[]])).rejects.toThrow(/invalid request/);
    const anon = (await one(`select has_function_privilege('anon','public.admin_set_assignments_archived(uuid[],boolean)','execute') anon,
      has_function_privilege('anon','public.admin_archive_unsubmitted_before(date)','execute') anon2`));
    expect(anon).toEqual({ anon: false, anon2: false });
  }, 60_000);
});
