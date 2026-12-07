import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { ADMIN, asActor, createOpsDb, OPS_MIGRATIONS, seedClass, testVerifier, STUDENT_PROFILE } from './helpers/ops-db.js';

const CORE = '20261115000000_kiosk_attendance_core.sql';
const FEATURE = '20261212000000_admin_attendance_code_retrieval.sql';
const featureUrl = new URL(`../supabase/migrations/${FEATURE}`, import.meta.url);
const migrations = () => [CORE, ...(existsSync(featureUrl) ? [FEATURE] : [])];
let db;
afterEach(async () => { if (db) await db.close(); db = null; });

describe('admin attendance-code retrieval migration', () => {
  it('allows only service_role to execute raw issuance and attributes the validated admin', async () => {
    db = await createOpsDb(migrations(), { supabaseDefaultPrivileges: true });
    const { student } = await seedClass(db);

    const privileges = (await db.query(`select
      has_function_privilege('anon', 'public.service_issue_attendance_code(uuid,uuid,text,text)', 'EXECUTE') as anon,
      has_function_privilege('authenticated', 'public.service_issue_attendance_code(uuid,uuid,text,text)', 'EXECUTE') as authenticated,
      has_function_privilege('service_role', 'public.service_issue_attendance_code(uuid,uuid,text,text)', 'EXECUTE') as service_role,
      to_regprocedure('public.admin_issue_attendance_code(uuid,text,text)') is null as old_retired
    `)).rows[0];
    expect(privileges).toEqual({ anon: false, authenticated: false, service_role: true, old_retired: true });

    await db.exec(`set role authenticated`);
    await expect(db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [
      ADMIN, student, await testVerifier('482913'), '730148',
    ])).rejects.toThrow(/permission denied/);

    await db.exec(`reset role`);
    await db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [
      ADMIN, student, await testVerifier('482913'), '482913',
    ]);
    const code = (await db.query(`select created_by, updated_by from public.student_attendance_codes where student_id=$1 and active`, [student])).rows[0];
    const audit = (await db.query(`select actor_id, actor_kind from public.operations_audit where entity='student_attendance_codes' order by id desc limit 1`)).rows[0];
    expect(code).toEqual({ created_by: ADMIN, updated_by: ADMIN });
    expect(audit).toEqual({ actor_id: ADMIN, actor_kind: 'admin' });
  }, 30_000);

  it('serializes issue and revoke on the same non-withdrawn student row', async () => {
    db = await createOpsDb(migrations());
    const issueDef = (await db.query(`select pg_get_functiondef('public.service_issue_attendance_code(uuid,uuid,text,text)'::regprocedure) as def`)).rows[0].def;
    const revokeDef = (await db.query(`select pg_get_functiondef('public.admin_revoke_attendance_code(uuid)'::regprocedure) as def`)).rows[0].def;
    for (const definition of [issueDef, revokeDef]) {
      expect(definition).toMatch(/from public\.students[\s\S]+status\s*<>\s*'withdrawn'[\s\S]+for update/i);
      expect(definition.indexOf('for update')).toBeLessThan(definition.indexOf('update public.student_attendance_codes'));
    }
  }, 30_000);

  it('revokes the active verifier, deletes the private value and exposes no code afterward', async () => {
    db = await createOpsDb(migrations());
    const { student } = await seedClass(db);
    const verifier = await testVerifier('482913');
    await db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [ADMIN, student, verifier, '482913']);

    await db.query(`select public.admin_revoke_attendance_code($1)`, [student]);

    expect((await db.query(`select active, revoke_reason from public.student_attendance_codes where code_verifier=$1`, [verifier])).rows[0])
      .toEqual({ active: false, revoke_reason: 'revoked' });
    expect((await db.query(`select count(*)::int as n from private.student_attendance_code_values where student_id=$1`, [student])).rows[0].n).toBe(0);
    expect((await db.query(`select public.admin_read_attendance_code($1) as result`, [student])).rows[0].result).toEqual({ state: 'none' });
    const audit = (await db.query(`select coalesce(string_agg(audit::text, ' '), '') as rows from public.operations_audit audit where entity='student_attendance_codes'`)).rows[0].rows;
    expect(audit).not.toContain('482913');
    expect(audit).not.toContain(verifier);
  }, 30_000);

  it('treats withdrawn students as not found without revoking or deleting their code', async () => {
    db = await createOpsDb(migrations());
    const { student } = await seedClass(db);
    const verifier = await testVerifier('482913');
    await db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [ADMIN, student, verifier, '482913']);
    await db.query(`update public.students set status='withdrawn' where id=$1`, [student]);

    await expect(db.query(`select public.admin_revoke_attendance_code($1)`, [student])).rejects.toThrow(/student not found/);
    expect((await db.query(`select active from public.student_attendance_codes where code_verifier=$1`, [verifier])).rows[0].active).toBe(true);
    expect((await db.query(`select code_value from private.student_attendance_code_values where student_id=$1`, [student])).rows[0].code_value).toBe('482913');
  }, 30_000);

  it('preserves an active legacy verifier and reports it as unavailable until an admin reissues it', async () => {
    db = await createOpsDb([CORE]);
    const { student } = await seedClass(db);
    const legacyVerifier = await testVerifier('482913');
    await db.query(`select public.admin_store_attendance_code_verifier($1, $2)`, [student, legacyVerifier]);
    await db.query(`select public.admin_create_class_session(
      (select class_group_id from public.enrollments where student_id=$1),
      '2099-11-16T07:00:00Z', '2099-11-16T08:30:00Z', 8
    )`, [student]);
    const deviceToken = (await db.query(`select public.admin_register_kiosk_device('legacy migration kiosk') as token`)).rows[0].token;

    await db.exec(await readFile(featureUrl, 'utf8'));

    expect((await db.query(
      `select active from public.student_attendance_codes where student_id=$1 and code_verifier=$2`,
      [student, legacyVerifier],
    )).rows[0].active).toBe(true);
    expect((await db.query(
      `select private.kiosk_attendance_at($1, 'check_in', $2, '2099-11-16T07:00:00Z', '198.51.100.7') as result`,
      [deviceToken, legacyVerifier],
    )).rows[0].result).toMatchObject({ result: 'checked_in' });
    expect((await db.query(`select public.admin_read_attendance_code($1) as result`, [student])).rows[0].result)
      .toEqual({ state: 'legacy_unavailable' });

    await db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [
      ADMIN, student, await testVerifier('730148'), '730148',
    ]);
    expect((await db.query(`select public.admin_read_attendance_code($1) as result`, [student])).rows[0].result)
      .toEqual({ state: 'retrievable', code: '730148' });
    expect((await db.query(
      `select active from public.student_attendance_codes where student_id=$1 and code_verifier=$2`,
      [student, legacyVerifier],
    )).rows[0].active).toBe(false);
  }, 30_000);

  it('atomically issues, reads and replaces the selected student current code', async () => {
    db = await createOpsDb(migrations());
    const { student } = await seedClass(db);

    expect((await db.query(`select public.admin_read_attendance_code($1) as result`, [student])).rows[0].result)
      .toEqual({ state: 'none' });

    const first = (await db.query(
      `select public.service_issue_attendance_code($1, $2, $3, $4) as result`,
      [ADMIN, student, await testVerifier('482913'), '482913'],
    )).rows[0].result;
    expect(first.issue_kind).toBe('issued');
    expect((await db.query(`select public.admin_read_attendance_code($1) as result`, [student])).rows[0].result)
      .toEqual({ state: 'retrievable', code: '482913' });

    const second = (await db.query(
      `select public.service_issue_attendance_code($1, $2, $3, $4) as result`,
      [ADMIN, student, await testVerifier('730148'), '730148'],
    )).rows[0].result;
    expect(second.issue_kind).toBe('rotated');
    expect((await db.query(`select public.admin_read_attendance_code($1) as result`, [student])).rows[0].result)
      .toEqual({ state: 'retrievable', code: '730148' });
    expect((await db.query(
      `select count(*)::int as n from public.student_attendance_codes where student_id=$1 and active`,
      [student],
    )).rows[0].n).toBe(1);
    expect((await db.query(
      `select active from public.student_attendance_codes where student_id=$1 and code_verifier=$2`,
      [student, await testVerifier('482913')],
    )).rows[0].active).toBe(false);
    expect((await db.query(
      `select active from public.student_attendance_codes where student_id=$1 and code_verifier=$2`,
      [student, await testVerifier('730148')],
    )).rows[0].active).toBe(true);
  }, 30_000);

  it('denies students, anonymous callers and every browser role direct private-table access', async () => {
    db = await createOpsDb(migrations(), { supabaseDefaultPrivileges: true });
    const { student } = await seedClass(db);
    await db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [
      ADMIN, student, await testVerifier('482913'), '482913',
    ]);

    await asActor(db, { uid: STUDENT_PROFILE, admin: false });
    await expect(db.query(`select public.admin_read_attendance_code($1)`, [student])).rejects.toThrow(/admin required/);
    await expect(db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [
      STUDENT_PROFILE, student, await testVerifier('730148'), '730148',
    ])).rejects.toThrow(/admin required/);

    await db.exec(`update public.profiles set suspended_at=now() where id='${ADMIN}'`);
    await expect(db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [
      ADMIN, student, await testVerifier('730148'), '730148',
    ])).rejects.toThrow(/admin required/);

    for (const role of ['anon', 'authenticated', 'service_role']) {
      await db.exec(`reset role; set role ${role}`);
      await expect(db.query(`select * from private.student_attendance_code_values`)).rejects.toThrow(/permission denied/);
    }
    await db.exec(`reset role; set role anon`);
    await expect(db.query(`select public.admin_read_attendance_code($1)`, [student])).rejects.toThrow(/permission denied/);
    await expect(db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [
      ADMIN, student, await testVerifier('730148'), '730148',
    ])).rejects.toThrow(/permission denied/);
  }, 30_000);

  it('retires verifier-only issuance and keeps plaintext out of public code rows and audit metadata', async () => {
    db = await createOpsDb(migrations());
    const { student } = await seedClass(db);
    await db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [
      ADMIN, student, await testVerifier('482913'), '482913',
    ]);

    const publicRows = (await db.query(
      `select row_to_json(code)::text as row from public.student_attendance_codes code where student_id=$1`,
      [student],
    )).rows.map((row) => row.row).join(' ');
    const auditRows = (await db.query(`select coalesce(string_agg(audit::text, ' '), '') as rows from public.operations_audit audit`)).rows[0].rows;
    expect(publicRows).not.toContain('482913');
    expect(auditRows).not.toContain('482913');
    expect(auditRows).not.toContain(await testVerifier('482913'));

    await db.exec(`set role authenticated`);
    await asActor(db);
    await expect(db.query(`select public.admin_store_attendance_code_verifier($1, $2)`, [
      student, await testVerifier('730148'),
    ])).rejects.toThrow(/permission denied/);
  }, 30_000);

  it('does not leak the code through the existing student 360 or admin aggregate payloads', async () => {
    db = await createOpsDb(OPS_MIGRATIONS);
    const { student } = await seedClass(db);
    await db.query(`select public.service_issue_attendance_code($1, $2, $3, $4)`, [
      ADMIN, student, await testVerifier('482913'), '482913',
    ]);

    const detail = (await db.query(`select public.admin_student_360($1) as payload`, [student])).rows[0].payload;
    const aggregate = (await db.query(`select public.admin_today_operations() as payload`)).rows[0].payload;
    for (const payload of [detail, aggregate]) {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain('482913');
      expect(serialized).not.toContain('code_value');
      expect(serialized).not.toContain('attendance_code');
    }
  }, 60_000);
});
