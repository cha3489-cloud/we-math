import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createOpsDb, seedClass, asActor, OPS_MIGRATIONS, STUDENT_PROFILE, OTHER_PROFILE } from './helpers/ops-db.js';

// Live SOLAPI daily-report selection, dispatcher-owned share tokens, manual reconciliation and
// delivery receipts, against the full operations migration chain.
const MIGRATION = '20261211000000_solapi_alimtalk_adapter.sql';
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const TOKEN_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const PHONE = '010-9876-5432';
const OTHER_PHONE = '010-5555-6666';
const ALLOW = ['01098765432'];
const START = '2099-11-18T07:00:00Z';
const END = '2099-11-18T08:30:00Z';
const DURING = '2099-11-18T07:10:00Z';
const T0 = '2099-11-18T10:00:00Z';
const T_LATE = '2099-11-18T10:06:00Z';

let db;
afterEach(async () => { if (db) await db.close(); db = null; });
const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const all = async (sql, params = []) => (await db.query(sql, params)).rows;
let reqN = 0;
const rid = () => `00000000-0000-4000-8000-${String(++reqN).padStart(12, '0')}`;

async function boot(opts) {
  db = await createOpsDb(OPS_MIGRATIONS.includes(MIGRATION) ? OPS_MIGRATIONS : [...OPS_MIGRATIONS, MIGRATION], opts);
  await asActor(db);
  const rev = (await one(`select public.admin_session_pilot_setting() as v`)).v.revision;
  await db.query(`select public.admin_set_session_pilot_enabled(true, $1)`, [rev]);
  await db.query(`select public.admin_approve_message_template(template_code) from public.message_templates`);
}

async function publishedReport(name, profile, phone = PHONE) {
  const s = await seedClass(db, { name });
  await db.query(`select public.admin_create_class_session($1, $2, $3, 8)`, [s.group, START, END]);
  await db.query(`update public.students set account_profile_id=$1 where id=$2`, [profile, s.student]);
  await db.query(`update public.guardians set phone=$1, name='보호자이름' where student_id=$2 and is_primary`, [phone, s.student]);
  await asActor(db, { uid: profile, admin: false });
  const c = (await one(`select private.session_pilot_checkin_at($1, 'partial', 'stuck_problem', 'first_line', null, null, '3', 40, $2::timestamptz) as v`, [rid(), DURING])).v;
  await asActor(db);
  const d = (await one(`select public.admin_create_or_get_daily_report_draft($1) as v`, [c.checkin_id])).v;
  await db.query(`select public.admin_approve_daily_report($1, $2, $3)`, [d.message_id, d.revision, d.body_hash]);
  await db.query(`select public.admin_publish_daily_report($1, $2, $3)`, [d.message_id, d.revision, d.body_hash]);
  return { id: d.message_id, student: s.student, revision: d.revision, hash: d.body_hash };
}

const claimSolapi = (at = T0, allow = ALLOW, code = 'daily_report', version = 1) =>
  one(`select private.claim_solapi_daily_reports_at($1, $2, $3::text[], 10, $4::timestamptz) v`, [code, version, allow, at]).then((r) => r.v);
const record = (c, outcome, code, providerId = null, at = T0) =>
  one(`select private.record_delivery_result_at($1, $2, $3, $4, $5, $6, false, $7::timestamptz) v`, [c.message_id, c.attempt_no, c.claim_nonce, outcome, code, providerId, at]).then((r) => r.v);
const receipt = (providerId, outcome, code = 'solapi_4000') =>
  one(`select public.service_record_solapi_receipt($1, $2, $3) v`, [providerId, outcome, code]).then((r) => r.v);
const message = (id) => one(`select status, failure_code, dispatch_locked_until, dry_run from public.parent_messages where id=$1`, [id]);
const attempts = (id) => all(`select attempt_no, provider, status, result_code, provider_request_id from public.message_delivery_attempts where message_id=$1 order by attempt_no`, [id]);
const shares = (id) => all(`select created_by, issued_via, revoked_at, revision, body_hash from private.daily_report_shares where message_id=$1 order by created_at, id`, [id]);

describe('live daily report claim selection', () => {
  it('claims only queued, approved daily_report v1 rows for allowlisted recipients and leaves everything else queued and unclaimed', async () => {
    await boot();
    const eligible = await publishedReport('김하나', STUDENT_PROFILE);
    const notAllowed = await publishedReport('박둘', OTHER_PROFILE, OTHER_PHONE);
    const attendanceStudent = await seedClass(db, { name: '이셋' });
    await db.query(`update public.guardians set phone=$1 where student_id=$2`, [PHONE, attendanceStudent.student]);
    const attendance = (await one(`select private.enqueue_parent_message($1, 'present', 'test:present:1', '{}'::jsonb) id`, [attendanceStudent.student])).id;
    expect((await message(attendance)).status).toBe('queued');

    const claims = await claimSolapi();
    expect(claims).toHaveLength(1);
    const c = claims[0];
    expect(Object.keys(c).sort()).toEqual(['attempt_no', 'claim_nonce', 'lease_expires_at', 'lesson_date', 'message_id', 'recipient_phone', 'report_token', 'student_name', 'template_code', 'template_version']);
    expect(c).toMatchObject({ message_id: eligible.id, attempt_no: 1, template_code: 'daily_report', template_version: 1, recipient_phone: PHONE, student_name: '김하나', lesson_date: '2099-11-18' });
    expect(c.claim_nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(c.report_token).toMatch(TOKEN_RE);
    expect(JSON.stringify(c)).not.toMatch(/수업 리포트|rendered_body|보호자이름/);
    expect(await attempts(eligible.id)).toEqual([{ attempt_no: 1, provider: 'kakao_alimtalk', status: 'requested', result_code: null, provider_request_id: null }]);

    for (const id of [notAllowed.id, attendance]) {
      expect(await message(id)).toMatchObject({ status: 'queued', failure_code: null, dispatch_locked_until: null });
      expect(await attempts(id)).toEqual([]);
    }
    expect(await shares(notAllowed.id)).toEqual([]);
  }, 120_000);

  it('does not claim a report whose template version no longer matches, or whose template approval is missing', async () => {
    await boot();
    const r = await publishedReport('김하나', STUDENT_PROFILE);
    await db.query(`update public.message_templates set template_version=2 where template_code='daily_report'`);
    expect(await claimSolapi()).toEqual([]);
    await db.query(`update public.message_templates set template_version=1, approved=false, approved_by=null, approved_at=null where template_code='daily_report'`);
    expect(await claimSolapi()).toEqual([]);
    expect(await message(r.id)).toMatchObject({ status: 'queued', dispatch_locked_until: null });
    expect(await attempts(r.id)).toEqual([]);
    expect(await shares(r.id)).toEqual([]);
  }, 120_000);

  it('fails closed on an unknown template code/version or an empty/invalid allowlist without touching any row', async () => {
    await boot();
    const r = await publishedReport('김하나', STUDENT_PROFILE);
    await expect(claimSolapi(T0, ALLOW, 'attendance_present', 1)).rejects.toThrow(/unsupported template mapping/);
    await expect(claimSolapi(T0, ALLOW, 'daily_report', 2)).rejects.toThrow(/unsupported template mapping/);
    expect(await claimSolapi(T0, [])).toEqual([]);
    expect(await claimSolapi(T0, ['not-a-phone'])).toEqual([]);
    expect(await attempts(r.id)).toEqual([]);
    expect(await shares(r.id)).toEqual([]);
  }, 120_000);

  it('issues a dispatcher-owned share only for the claimed row, readable by the guardian link, without revoking admin shares', async () => {
    await boot();
    const r = await publishedReport('김하나', STUDENT_PROFILE);
    const admin = (await one(`select public.admin_issue_daily_report_share($1, $2, $3) v`, [r.id, r.revision, r.hash])).v;
    const [c] = await claimSolapi();
    const rows = await shares(r.id);
    expect(rows.map((s) => [s.issued_via, s.created_by === null, s.revoked_at === null])).toEqual([['admin', false, true], ['dispatcher', true, true]]);
    expect(rows[1]).toMatchObject({ revision: r.revision, body_hash: r.hash });
    expect((await one(`select private.read_shared_daily_report_at($1, $2::timestamptz) v`, [c.report_token, T0])).v.status).toBe('ready');
    // Admin shares are issued at real now(), so they are read at now().
    expect((await one(`select private.read_shared_daily_report_at($1, now()) v`, [admin.token])).v.status).toBe('ready');
    // The raw token is never stored, and the audit evidence carries no token, phone or name.
    expect((await one(`select count(*)::int n from private.daily_report_shares where token_hash=$1`, [sha(c.report_token)])).n).toBe(1);
    const audit = JSON.stringify(await all(`select after_data from public.operations_audit where entity='daily_report_share'`));
    expect(audit).toContain('share_issued_for_dispatch');
    for (const canary of [c.report_token, sha(c.report_token), '9876', '김하나', c.claim_nonce]) expect([canary, audit.includes(canary)]).toEqual([canary, false]);
    // Admin-issued shares still require an admin creator.
    await expect(db.query(`insert into private.daily_report_shares (message_id, revision, body_hash, token_hash, expires_at, created_by, issued_via)
      values ($1, $2, $3, $4, now() + interval '1 day', null, 'admin')`, [r.id, r.revision, r.hash, sha('x')])).rejects.toThrow();
  }, 120_000);
});

describe('manual reconciliation (never auto-retry an ambiguous live send)', () => {
  it('records an unknown outcome as failed/manual_reconcile and never reclaims it', async () => {
    await boot();
    const r = await publishedReport('김하나', STUDENT_PROFILE);
    const [c] = await claimSolapi();
    expect(await record(c, 'unknown', 'network_unknown')).toBe('failed');
    expect(await message(r.id)).toMatchObject({ status: 'failed', failure_code: 'manual_reconcile', dispatch_locked_until: null });
    expect(await attempts(r.id)).toEqual([{ attempt_no: 1, provider: 'kakao_alimtalk', status: 'failed', result_code: 'network_unknown', provider_request_id: null }]);
    expect(await claimSolapi('2099-11-18T11:00:00Z')).toEqual([]);
    expect((await shares(r.id))).toHaveLength(1);
  }, 120_000);

  it('keeps a known provider id on an unknown outcome so receipts cannot resurrect it', async () => {
    await boot();
    const r = await publishedReport('김하나', STUDENT_PROFILE);
    const [c] = await claimSolapi();
    expect(await record(c, 'unknown', 'record_failed_after_send', 'PM-1')).toBe('failed');
    expect((await attempts(r.id))[0]).toMatchObject({ status: 'failed', provider_request_id: 'PM-1' });
    expect(await receipt('PM-1', 'delivered')).toBe('ignored_terminal');
    expect(await message(r.id)).toMatchObject({ status: 'failed', failure_code: 'manual_reconcile' });
  }, 120_000);

  it('turns an expired live lease (acceptance possibly unrecorded) into manual reconciliation in both claim paths', async () => {
    await boot();
    const a = await publishedReport('김하나', STUDENT_PROFILE);
    await claimSolapi();
    expect(await claimSolapi(T_LATE)).toEqual([]);
    expect(await message(a.id)).toMatchObject({ status: 'failed', failure_code: 'manual_reconcile', dispatch_locked_until: null });
    expect(await attempts(a.id)).toEqual([{ attempt_no: 1, provider: 'kakao_alimtalk', status: 'failed', result_code: 'lease_expired_unknown', provider_request_id: null }]);
    expect(await shares(a.id)).toHaveLength(1);

    const b = await publishedReport('박둘', OTHER_PROFILE);
    await claimSolapi('2099-11-18T12:00:00Z');
    // Switching back to dry_run must not "send" an outstanding live attempt either.
    const generic = (await one(`select private.claim_parent_messages_at('dry_run', 20, '2099-11-18T12:06:00Z'::timestamptz) v`)).v;
    expect(generic.map((x) => x.message_id)).not.toContain(b.id);
    expect(await message(b.id)).toMatchObject({ status: 'failed', failure_code: 'manual_reconcile' });
  }, 120_000);

  it('the generic claim refuses the live provider name', async () => {
    await boot();
    await expect(db.query(`select private.claim_parent_messages_at('kakao_alimtalk', 20, now())`)).rejects.toThrow(/invalid provider/);
    await expect(db.query(`select public.service_claim_parent_messages('kakao_alimtalk', 20)`)).rejects.toThrow(/invalid provider/);
  }, 120_000);

  it('reclaims only after a proven-not-accepted retryable result, revoking the unsent dispatcher token only', async () => {
    await boot();
    const r = await publishedReport('김하나', STUDENT_PROFILE);
    const admin = (await one(`select public.admin_issue_daily_report_share($1, $2, $3) v`, [r.id, r.revision, r.hash])).v;
    const [c1] = await claimSolapi();
    expect(await record(c1, 'retryable', 'http_429')).toBe('queued');
    const [c2] = await claimSolapi('2099-11-18T10:01:00Z');
    expect(c2.attempt_no).toBe(2);
    expect(c2.report_token).not.toBe(c1.report_token);
    expect((await one(`select private.read_shared_daily_report_at($1, $2::timestamptz) v`, [c1.report_token, T0])).v.status).toBe('unavailable');
    expect((await one(`select private.read_shared_daily_report_at($1, $2::timestamptz) v`, [c2.report_token, T0])).v.status).toBe('ready');
    expect((await one(`select private.read_shared_daily_report_at($1, now()) v`, [admin.token])).v.status).toBe('ready');
    expect((await shares(r.id)).map((s) => [s.issued_via, s.revoked_at === null])).toEqual([['admin', true], ['dispatcher', false], ['dispatcher', true]]);
  }, 120_000);
});

describe('provider acceptance and delivery receipts', () => {
  it('persists the provider message id with the sent state, then applies receipts idempotently without regressing terminal state', async () => {
    await boot();
    const r = await publishedReport('김하나', STUDENT_PROFILE);
    const [c] = await claimSolapi();
    await expect(record(c, 'sent', 'accepted', null)).rejects.toThrow(/provider request id required/);
    expect(await record(c, 'sent', 'accepted', 'PM-1')).toBe('sent');
    expect(await message(r.id)).toMatchObject({ status: 'sent', dry_run: false });
    expect((await attempts(r.id))[0]).toMatchObject({ status: 'accepted', provider_request_id: 'PM-1' });

    expect(await receipt('PM-unknown', 'delivered')).toBe('unmatched');
    expect(await receipt('PM-1', 'delivered')).toBe('recorded');
    expect(await receipt('PM-1', 'delivered')).toBe('duplicate');
    expect(await receipt('PM-1', 'failed', 'solapi_3104')).toBe('ignored_terminal');
    expect(await message(r.id)).toMatchObject({ status: 'delivered' });
    expect((await attempts(r.id))[0]).toMatchObject({ status: 'delivered', result_code: 'solapi_4000' });
  }, 120_000);

  it('keeps a failed receipt terminal when a late delivered event arrives out of order', async () => {
    await boot();
    const r = await publishedReport('김하나', STUDENT_PROFILE);
    const [c] = await claimSolapi();
    await record(c, 'sent', 'accepted', 'PM-2');
    expect(await receipt('PM-2', 'failed', 'solapi_3104')).toBe('recorded');
    expect(await receipt('PM-2', 'delivered')).toBe('ignored_terminal');
    expect(await message(r.id)).toMatchObject({ status: 'failed', failure_code: 'solapi_3104' });
    await expect(receipt('PM-2', 'sent')).rejects.toThrow(/invalid receipt outcome/);
  }, 120_000);

  it('rejects a duplicate provider message id across live attempts', async () => {
    await boot();
    await publishedReport('김하나', STUDENT_PROFILE);
    await publishedReport('박둘', OTHER_PROFILE);
    const [c1, c2] = await claimSolapi();
    await record(c1, 'sent', 'accepted', 'PM-dup');
    await expect(record(c2, 'sent', 'accepted', 'PM-dup')).rejects.toThrow();
  }, 120_000);
});

describe('privileges', () => {
  it('exposes the live claim and receipt RPCs to service_role only, and keeps helpers private', async () => {
    await boot({ supabaseDefaultPrivileges: true });
    for (const fn of ['public.service_claim_solapi_daily_reports(text,integer,text[],integer)', 'public.service_record_solapi_receipt(text,text,text)']) {
      const p = await one(`select has_function_privilege('anon', $1, 'execute') a, has_function_privilege('authenticated', $1, 'execute') u,
        has_function_privilege('service_role', $1, 'execute') s, has_function_privilege('public', $1, 'execute') pub, p.prosecdef d,
        array_to_string(p.proconfig, ',') cfg from pg_proc p where p.oid = $1::regprocedure`, [fn]);
      expect([fn, p]).toEqual([fn, { a: false, u: false, s: true, pub: false, d: true, cfg: 'search_path=""' }]);
    }
    const leaks = await all(`select p.oid::regprocedure::text fn from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'private' and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
        or has_function_privilege('service_role', p.oid, 'execute'))`);
    expect(leaks).toEqual([]);
  }, 120_000);
});
