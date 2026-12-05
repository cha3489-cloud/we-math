import { afterEach, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { createOpsDb, asActor, OPS_MIGRATIONS } from './helpers/ops-db.js';

// Final review fixes: server-side board filtering + real pagination, payload-bound consultation
// claims (mixed Edge/DB versions), and class-group locks before every capacity mutation.
const MIGRATION = '20261205000000_admissions_enrollment.sql';

let db;
afterEach(async () => { if (db) await db.close(); db = null; });
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OPEN = ['new', 'contacted', 'consult_scheduled', 'consulted', 'decision_pending'];
const STATES = [...OPEN, 'enrolled', 'closed'];

async function boot() {
  db = await createOpsDb(OPS_MIGRATIONS);
  await asActor(db);
}

// ── (1) board: server-side filter + pagination ──────────────────────────────
describe('admissions board server-side filtering and pagination', () => {
  const board = async (state, offset, limit) => (await one(`select public.admin_admissions_board($1, $2, $3) as v`, [state, offset, limit])).v;
  async function pageAll(state, limit = 100) {
    const ids = [];
    let page;
    let offset = 0;
    do {
      page = await board(state, offset, limit);
      ids.push(...page.items.map((i) => i.id));
      for (const item of page.items) {
        if (state) expect(item.state).toBe(state);
        else expect(OPEN).toContain(item.state);
        expect(item).not.toHaveProperty('guardian_phone');
      }
      expect(page.items.length).toBeLessThanOrEqual(limit);
      offset += page.items.length;
    } while (page.has_more);
    return { ids, last: page };
  }

  // 620 inquiries: open states spread over time (the oldest open ones are older than the 500
  // newest rows), recent closed rows, 40 closed > 30 days ago (ineligible) and one real enrollment.
  async function seed() {
    await db.exec(`set session_replication_role = replica`);
    await db.query(`
      insert into public.admission_inquiries (source, source_key, source_fingerprint, state, student_name, grade, guardian_phone, consult_at, created_at, updated_at)
      select 'web_form', ('00000000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid, repeat('a', 64),
        (array['new', 'contacted', 'consult_scheduled', 'consulted', 'decision_pending', 'closed'])[1 + n % 6],
        '학생' || n, '중2', '0101234' || lpad(n::text, 4, '0'),
        case when n % 6 = 2 then now() else null end,
        now() - (n || ' hours')::interval,
        case when n > 580 then now() - interval '40 days' else now() - (n || ' minutes')::interval end
      from generate_series(1, 620) n`);
    // Ineligible: closed long ago (all n > 580 that are open stay eligible; make them closed).
    await db.query(`update public.admission_inquiries set state = 'closed', consult_at = null
      where source_key >= '00000000-0000-4000-9000-000000000581'`);
    await db.exec(`set session_replication_role = origin`);
  }

  it('returns counts for every eligible inquiry and pages each filter to exactly its count', async () => {
    await boot();
    await seed();
    // One real conversion so every state tile is exercised.
    const course = (await one(`insert into public.courses (name) values ('과정') returning id`)).id;
    const group = (await one(`insert into public.class_groups (course_id, name) values ($1, '반') returning id`, [course])).id;
    const schedule = (await one(`select public.admin_create_class_schedule($1, 3, '16:00', 90, 5, 10, 15, '2026-01-01', null) as id`, [group])).id;
    const id = (await one(`select public.admin_create_admission_inquiry($1, '전환', '중2', '', '01099990000', '') as id`, [uuid(1)])).id;
    const step = async (to, at = null) => {
      const { revision } = await one(`select revision from public.admission_inquiries where id=$1`, [id]);
      await db.query(`select public.admin_transition_admission($1, $2, $3, $4::timestamptz, null)`, [id, revision, to, at]);
    };
    const r1 = (await one(`select revision from public.admission_inquiries where id=$1`, [id])).revision;
    await db.query(`select public.admin_set_admission_choices($1, $2, $3, null)`, [id, r1, schedule]);
    await step('consult_scheduled', '2026-12-10T07:00:00Z');
    await step('consulted');
    const r2 = (await one(`select revision from public.admission_inquiries where id=$1`, [id])).revision;
    await db.query(`select public.admin_convert_admission($1, $2, 1, null, '2026-12-14')`, [id, r2]);

    const first = await board(null, 0, 100);
    const counts = first.counts;
    const eligible = (await one(`select count(*)::int n from public.admission_inquiries where state not in ('enrolled', 'closed') or updated_at >= now() - interval '30 days'`)).n;
    expect(Object.keys(counts).sort()).toEqual([...STATES].sort());
    expect(STATES.reduce((s, k) => s + counts[k], 0)).toBe(eligible);
    expect(eligible).toBeGreaterThan(500);
    expect(counts.enrolled).toBe(1);
    const openTotal = OPEN.reduce((s, k) => s + counts[k], 0);
    expect(openTotal).toBeGreaterThan(450);

    // No filter = open states only; total/has_more describe that filter, not all eligible rows.
    expect(first.total).toBe(openTotal);
    expect(first.has_more).toBe(true);
    expect(first.items).toHaveLength(100);
    const open = await pageAll(null);
    expect(open.ids).toHaveLength(openTotal);
    expect(new Set(open.ids).size).toBe(openTotal);
    expect(open.last.has_more).toBe(false);

    for (const state of STATES) {
      const { ids } = await pageAll(state, 37);
      expect(ids).toHaveLength(counts[state]);
      expect(new Set(ids).size).toBe(counts[state]);
      expect((await board(state, 0, 1)).total).toBe(counts[state]);
    }

    // The oldest open inquiries (beyond the newest 500 eligible rows) are reachable.
    const oldestOpen = (await one(`select id from public.admission_inquiries where state not in ('enrolled', 'closed') order by updated_at asc, id desc limit 1`)).id;
    expect(open.ids).toContain(oldestOpen);
    expect(open.ids.at(-1)).toBe(oldestOpen);
    const newestRank = (await all(`select id from public.admission_inquiries where state not in ('enrolled', 'closed') or updated_at >= now() - interval '30 days' order by updated_at desc, id limit 500`)).map((r) => r.id);
    expect(newestRank).not.toContain(oldestOpen);
  }, 120_000);

  it('bounds offset/limit and rejects unknown states', async () => {
    await boot();
    for (const [state, offset, limit] of [[null, -1, 10], [null, 0, 0], [null, 0, 101], ['bogus', 0, 10], [null, 1_000_001, 10]]) {
      await expect(board(state, offset, limit)).rejects.toThrow(/invalid admissions board page/);
    }
    // Defaults keep the no-argument call working (first page of open inquiries).
    const v = (await one(`select public.admin_admissions_board() as v`)).v;
    expect(v).toMatchObject({ total: 0, has_more: false, items: [], offset: 0 });
    expect(v).not.toHaveProperty('truncated');
  }, 60_000);

  it('stays admin-only with the paged signature', async () => {
    await boot();
    await asActor(db, { uid: null, admin: false });
    await expect(board(null, 0, 10)).rejects.toThrow(/admin required/);
    await asActor(db);
    const grants = await one(`select has_function_privilege('anon', 'public.admin_admissions_board(text,integer,integer)', 'execute') anon,
      has_function_privilege('authenticated', 'public.admin_admissions_board(text,integer,integer)', 'execute') auth,
      has_function_privilege('service_role', 'public.admin_admissions_board(text,integer,integer)', 'execute') svc,
      (select count(*)::int from pg_proc where proname = 'admin_admissions_board') overloads`);
    expect(grants).toEqual({ anon: false, auth: true, svc: false, overloads: 1 });
  }, 60_000);
});

// ── (2) payload-bound consultation claims ───────────────────────────────────
describe('consultation intake claim bound to a payload fingerprint', () => {
  const FP_A = 'a'.repeat(64);
  const FP_B = 'b'.repeat(64);
  const legacyClaim = async (n) => (await one(`select public.claim_consultation_intake_submission($1::uuid) as r`, [uuid(n)])).r;
  const boundClaim = async (n, fp) => (await one(`select public.claim_consultation_intake_submission($1::uuid, $2::text) as r`, [uuid(n), fp])).r;
  const complete = (n) => db.query(`select public.complete_consultation_intake_submission($1, 'page-' || $2::text)`, [uuid(n), String(n)]);
  const fail = (n) => db.query(`select public.fail_consultation_intake_submission($1)`, [uuid(n)]);
  const ledgerRows = async () => (await one(`select count(*)::int n from public.admission_inquiries`)).n;

  it('migration-first: legacy rows keep working for the old Edge and are unverifiable (conflict) for the new claim', async () => {
    // Production order: consultation table already exists with legacy rows written by the old Edge.
    db = await createOpsDb(OPS_MIGRATIONS.slice(0, OPS_MIGRATIONS.indexOf(MIGRATION)));
    await asActor(db, { uid: null, admin: false });
    expect(await legacyClaim(1)).toBe('claimed');
    await complete(1);
    expect(await legacyClaim(2)).toBe('claimed');
    expect(await legacyClaim(3)).toBe('claimed');
    await fail(3);
    await asActor(db);
    await db.exec(await readFile(new URL(`../supabase/migrations/${MIGRATION}`, import.meta.url), 'utf8'));
    // (PGlite has no BYPASSRLS service_role, so table reads below run as the owner.)
    const rows = await all(`select submission_id, payload_fingerprint from public.consultation_intake_submissions order by 1`);
    expect(rows.map((r) => r.payload_fingerprint)).toEqual([null, null, null]);
    await db.exec(`set role service_role`);
    // Completed, pending and failed legacy rows: never reported as success, never claimed.
    for (const n of [1, 2, 3]) expect(await boundClaim(n, FP_A)).toBe('conflict');
    await db.exec(`reset role`);
    expect((await all(`select status from public.consultation_intake_submissions order by submission_id`)).map((r) => r.status))
      .toEqual(['completed', 'pending', 'failed']);
    await db.exec(`set role service_role`);
    // The old one-argument claim is still there for the old Edge.
    expect(await legacyClaim(1)).toBe('completed');
    expect(await legacyClaim(4)).toBe('claimed');
    await db.exec(`reset role`);
    expect(await ledgerRows()).toBe(0);
  }, 60_000);

  it('binds a new id to its fingerprint and keeps claimed/pending/reconcile/completed semantics only for the same payload', async () => {
    await boot();
    await db.exec(`set role service_role`);
    expect(await boundClaim(10, FP_A)).toBe('claimed');
    await db.exec(`reset role`);
    expect((await one(`select payload_fingerprint from public.consultation_intake_submissions where submission_id=$1`, [uuid(10)])).payload_fingerprint).toBe(FP_A);
    await db.exec(`set role service_role`);
    expect(await boundClaim(10, FP_A)).toBe('pending');
    expect(await boundClaim(10, FP_B)).toBe('conflict');
    await db.exec(`reset role`);
    await db.query(`update public.consultation_intake_submissions set updated_at = now() - interval '3 minutes' where submission_id=$1`, [uuid(10)]);
    await db.exec(`set role service_role`);
    expect(await boundClaim(10, FP_B)).toBe('conflict');
    expect(await boundClaim(10, FP_A)).toBe('reconcile');
    await complete(10);
    expect(await boundClaim(10, FP_A)).toBe('completed');
    expect(await boundClaim(10, FP_B)).toBe('conflict');

    // A released claim is immediately re-claimable with the same payload (no 2-minute poison).
    expect(await boundClaim(11, FP_A)).toBe('claimed');
    await fail(11);
    expect(await boundClaim(11, FP_B)).toBe('conflict');
    expect(await boundClaim(11, FP_A)).toBe('claimed');

    await expect(boundClaim(12, 'not-a-fingerprint')).rejects.toThrow(/payload fingerprint/);
    await expect(boundClaim(12, null)).rejects.toThrow(/payload fingerprint/);
    await db.exec(`reset role`);
  }, 60_000);

  it('makes a row reclaimed by the old one-argument claim unverifiable for the new claim', async () => {
    await boot();
    await db.exec(`set role service_role`);
    expect(await boundClaim(20, FP_A)).toBe('claimed');
    await fail(20);
    // Old Edge (mixed versions) re-claims the failed id with content the database cannot see.
    expect(await legacyClaim(20)).toBe('claimed');
    expect(await boundClaim(20, FP_A)).toBe('conflict');
    await db.exec(`reset role`);
  }, 60_000);

  it('is service-only and adds no grants to the old claim', async () => {
    await boot();
    const fns = await all(`select p.oid::regprocedure::text as sig, has_function_privilege('anon', p.oid, 'execute') anon,
        has_function_privilege('authenticated', p.oid, 'execute') auth, has_function_privilege('service_role', p.oid, 'execute') svc,
        p.prosecdef as definer
      from pg_proc p where p.proname = 'claim_consultation_intake_submission' order by 1`);
    expect(fns).toEqual([
      { sig: 'claim_consultation_intake_submission(uuid)', anon: false, auth: false, svc: true, definer: true },
      { sig: 'claim_consultation_intake_submission(uuid,text)', anon: false, auth: false, svc: true, definer: true },
    ]);
    const table = await one(`select has_table_privilege('anon', 'public.consultation_intake_submissions', 'select') anon,
      has_table_privilege('authenticated', 'public.consultation_intake_submissions', 'select') auth`);
    expect(table).toEqual({ anon: false, auth: false });
  }, 60_000);
});

// ── (3) capacity serialization ──────────────────────────────────────────────
describe('class group lock before every capacity mutation', () => {
  const def = async (sig) => (await one(`select pg_get_functiondef($1::regprocedure) as d`, [sig])).d;
  const at = (text, re) => { const m = re.exec(text); return m ? m.index : -1; };
  const body = (text) => text.slice(text.indexOf('\nbegin'));

  it('update: existing schedule → class group → overlap → update; never group before schedule', async () => {
    await boot();
    const d = body(await def('public.admin_update_class_schedule(uuid,integer,integer,text,integer,integer,integer,integer,date,date)'));
    const scheduleLock = at(d, /from public\.class_schedules[^;]*for update/);
    const groupLock = at(d, /from public\.class_groups[^;]*for update/);
    const overlap = d.indexOf('assert_no_schedule_overlap(');
    const update = at(d, /update public\.class_schedules/);
    expect([scheduleLock, groupLock, overlap, update].every((i) => i > 0)).toBe(true);
    expect(scheduleLock).toBeLessThan(groupLock);
    expect(groupLock).toBeLessThan(overlap);
    expect(overlap).toBeLessThan(update);
    expect(d.slice(0, scheduleLock)).not.toMatch(/public\.class_groups/);
  }, 60_000);

  it('create: class group lock before overlap and insert', async () => {
    await boot();
    const d = body(await def('public.admin_create_class_schedule(uuid,integer,text,integer,integer,integer,integer,date,date)'));
    const groupLock = at(d, /from public\.class_groups[^;]*for update/);
    const overlap = d.indexOf('assert_no_schedule_overlap(');
    const insert = at(d, /insert into public\.class_schedules/);
    expect([groupLock, overlap, insert].every((i) => i > 0)).toBe(true);
    expect(groupLock).toBeLessThan(overlap);
    expect(overlap).toBeLessThan(insert);
    expect(d).not.toMatch(/from public\.class_schedules[^;]*for update/);
  }, 60_000);

  it('conversion keeps selected schedule → group; signatures, grants and behavior are preserved', async () => {
    await boot();
    const conv = body(await def('public.admin_convert_admission(uuid,integer,integer,uuid,date)'));
    expect(at(conv, /from public\.class_schedules[^;]*for update/)).toBeLessThan(at(conv, /from public\.class_groups[^;]*for update/));
    const grants = await all(`select p.oid::regprocedure::text sig, has_function_privilege('anon', p.oid, 'execute') anon,
        has_function_privilege('authenticated', p.oid, 'execute') auth, has_function_privilege('service_role', p.oid, 'execute') svc
      from pg_proc p where p.proname in ('admin_create_class_schedule', 'admin_update_class_schedule') order by 1`);
    expect(grants.map((g) => [g.sig, g.anon, g.auth, g.svc])).toEqual([
      ['admin_create_class_schedule(uuid,integer,text,integer,integer,integer,integer,date,date)', false, true, false],
      ['admin_update_class_schedule(uuid,integer,integer,text,integer,integer,integer,integer,date,date)', false, true, false],
    ]);
    const course = (await one(`insert into public.courses (name) values ('과정') returning id`)).id;
    const group = (await one(`insert into public.class_groups (course_id, name) values ($1, '반') returning id`, [course])).id;
    const s = (await one(`select public.admin_create_class_schedule($1, 3, '16:00', 90, 5, 10, 15, '2026-01-01', null) as id`, [group])).id;
    await expect(db.query(`select public.admin_create_class_schedule($1, 3, '16:30', 90, 5, 10, 15, '2026-01-01', null)`, [group])).rejects.toThrow();
    const { revision } = await one(`select revision from public.class_schedules where id=$1`, [s]);
    expect((await one(`select public.admin_update_class_schedule($1, $2, 3, '17:00', 90, 4, 10, 15, '2026-01-01', null) as r`, [s, revision])).r).toBe(revision + 1);
    await asActor(db, { uid: null, admin: false });
    await expect(db.query(`select public.admin_create_class_schedule($1, 4, '16:00', 90, 5, 10, 15, '2026-01-01', null)`, [group])).rejects.toThrow(/admin required/);
    await asActor(db);
  }, 60_000);
});
